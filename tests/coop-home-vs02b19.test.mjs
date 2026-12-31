import test,{before} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire,isBuiltin} from 'node:module';
import {resolve} from 'node:path';
import {build} from 'vite';
import {JSDOM} from 'jsdom';
import {IDBFactory} from 'fake-indexeddb';
import {createPlayStorage} from '../src/coop/play-storage.mjs';

let api;
const factory=new IDBFactory();
before(async()=>{
  await build({configFile:false,publicDir:false,logLevel:'error',resolve:{alias:[
    {find:/^phaser$/,replacement:resolve('server/headless-presentation.mjs')},
    {find:/^phaser3-rex-plugins\/.*$/,replacement:resolve('server/headless-rex.mjs')}],},ssr:{noExternal:true},
    build:{ssr:resolve('tests/fixtures/coop-play-ui-entry.mjs'),outDir:resolve('build/coop-home-ui-test'),emptyOutDir:true,minify:false,
      rollupOptions:{external:isBuiltin,output:{format:'cjs',entryFileNames:'entry.cjs'}}}});
  api=createRequire(import.meta.url)('../build/coop-home-ui-test/entry.cjs');api.describeOriginalCatalogs();
});

test('root chooses the original home UI; direct solo and cooperative entry retain the original login paths',()=>{
  globalThis.location={origin:'http://localhost:8031'};
  assert.deepEqual(api.entryPhases({},false,false).map(p=>p.constructor),[api.HomePhase]);
  assert.deepEqual(api.entryPhases({},false,true).map(p=>p.constructor),[api.LoginPhase,api.TitlePhase]);
  assert.equal(api.entryPhases({},true,false).at(-1).constructor,api.CoopPlayPhase);
});

function home(t) {
  const dom = new JSDOM('<body></body>', {url:'http://localhost:8031/'});
  globalThis.document=dom.window.document; globalThis.indexedDB=factory;
  const assigned=[],modes=[];
  globalThis.location={origin:dom.window.location.origin,search:'',assign:url=>assigned.push(url)};
  globalThis.localStorage=dom.window.localStorage;globalThis.sessionStorage=dom.window.sessionStorage;
  const runtime=api.createOriginalRuntime('home-default',{trainerId:1,secretId:2});
  const scene={gameData:{unchanged:true},executeWithSeedOffset:(fn,offset,seed)=>api.withStarterRandomContext(runtime.context,()=>runtime.scene.executeWithSeedOffset(fn,offset,seed)),events:{once(){}},fadeOutBgm(){},ui:{fadeIn(){},clearText(){},showText(){},getMode:()=>modes.at(-1)?.[0]??0,
    setMode:async (...args)=>{modes.push(args);}}};
  const p=new api.HomePhase(scene),showHome=p.showHome.bind(p);
  p.showHome=(...args)=>p.homeReady=showHome(...args);
  const startEgg=p.finishEggHatches.bind(p);p.finishEggHatches=(...args)=>p.startReady=startEgg(...args);p.start();
  t.after(async()=>{p.dispose();dom.window.close();
    await new Promise((resolve,reject)=>{const q=factory.deleteDatabase('coop-play-v1');q.onsuccess=resolve;q.onerror=()=>reject(q.error);});
  });
  return {p,scene,assigned,modes};
}
async function settle(p) {await p.startReady;await p.homeReady;await p.transitions;await new Promise(r=>setTimeout(r,10));await p.transitions;}

test('original Title callbacks route once, obsolete callbacks cannot navigate, return stays available',async t=>{
  const {p,assigned,modes}=home(t);await settle(p);
  const old=modes.at(-1)[1].options;
  await p.showHome();old[0].handler();assert.deepEqual(assigned,[]);
  const fresh=modes.at(-1)[1].options;fresh[1].handler();fresh[1].handler();
  assert.deepEqual(assigned,['/coop-play.html?fresh=1']);assert.equal(document.querySelector('#home-return'),null);
});

test('home settings return to the live home menu without replacing the profile view',async t=>{
  const {p,scene,modes}=home(t);await settle(p);
  const live=scene.gameData,sounds=[];scene.playSound=key=>sounds.push(key);
  assert.ok(modes.at(-1)[1].options.some(o=>o.label==='游戏设置／音量'));
  await p.showSettings();
  assert.equal(modes.at(-1)[0],api.Mode.SETTINGS);
  const cancel=modes.at(-1)[1].onCancel;
  cancel();await p.homeReady;await p.transitions;
  assert.equal(modes.at(-1)[0],api.Mode.TITLE);
  assert.equal(scene.gameData,live);assert.deepEqual(sounds,['menu_open']);
  await p.showPersonal();
  assert.ok(modes.at(-1)[1].options.some(o=>o.label==='宝可梦图鉴'));
});

test('menu sound volume is independent and replay does not multiply a shared sound config',()=>{
  const played=[],scene=Object.assign(Object.create(api.BattleScene.prototype),{
    masterVolume:.5,uiVolume:.2,seVolume:.8,bgmVolume:.6,bgmCache:new Set(['menu']),
    sound:{play:(key,config)=>played.push([key,config.volume]),get:()=>({})},
  });
  const config={volume:.5};
  scene.playSound('select',config);scene.playSound('select',config);scene.playSound('hit',config);
  assert.deepEqual(played,[['select',.05],['select',.05],['hit',.2]]);
  assert.equal(config.volume,.5);
  const sounds=['menu','menu_open','hit'].map(key=>({key,setVolume(volume){this.volume=volume;}}));
  scene.sound.getAllPlaying=()=>sounds;scene.updateSoundVolume();
  assert.deepEqual(sounds.map(s=>s.volume),[.3,.1,.4]);
});

test('grouped home and collection menus restore selected entries on return',async t=>{
  const {p,modes}=home(t);await settle(p);
  assert.equal(modes.at(-1)[1].options.length,6);
  modes.at(-1)[1].options.find(o=>o.label==='图鉴／蛋／收藏').handler();await p.transitions;
  assert.equal(modes.at(-1)[1].contextLabel,'图鉴／蛋／收藏');
  modes.at(-1)[1].options.find(o=>o.label==='返回初始界面').handler();await p.homeReady;await p.transitions;
  assert.equal(modes.at(-1)[1].initialIndex,3);
  modes.at(-1)[1].options[3].handler();await p.transitions;
  const collection=modes.at(-1)[1];
  assert.ok(collection.options.some(o=>o.label==='糖果与永久降费'));
  assert.equal(collection.initialIndex,collection.options.findIndex(o=>o.label==='返回初始界面'));
});

test('late music loads cannot replace a newer track or revive a retired scene',()=>{
  const completed=[],played=[];
  const scene=Object.assign(Object.create(api.BattleScene.prototype),{bgmCache:new Set(),arena:{bgm:'plains'},
    masterVolume:1,bgmVolume:1,getBgmLoopPoint:()=>0,loadBgm(){},
    load:{once:(_event,callback)=>completed.push(callback),isLoading:()=>true},
    sound:{add:key=>({key,isPlaying:false,play(){played.push(key);this.isPlaying=true;},on(){},stop(){}})}});
  scene.playBgm('title');scene.playBgm('menu');completed.splice(0).forEach(fn=>fn());
  assert.deepEqual(played,['menu']);
  const abort=new AbortController();scene.playBgm('title',false,abort.signal);abort.abort();completed.splice(0).forEach(fn=>fn());
  assert.deepEqual(played,['menu']);
  scene.playBgm('title');scene.appRetired=true;completed.splice(0).forEach(fn=>fn());
  assert.deepEqual(played,['menu']);
});

test('remembered last menu option restores its scroll and a new short menu resets it',()=>{
  let drawn=[];
  const handler=Object.assign(Object.create(api.AbstractOptionSelectUiHandler.prototype),{
    scrollCursor:4,scene:{ui:{bringToTop(){}}},optionSelectContainer:{setVisible(){}},
    setupOptions(){drawn=this.getOptionsWithScroll().map(o=>o.label);},
    cursorObj:{setPositionRelative(){}},optionSelectBg:{},
  });
  const options=Array.from({length:7},(_,i)=>({label:String(i),handler(){}}));
  handler.show([{options,maxOptions:6,initialIndex:6}]);
  assert.equal(drawn.at(-1),'6');assert.equal(handler.cursor+handler.scrollCursor-1,6);
  handler.show([{options:options.slice(0,3),maxOptions:6}]);
  assert.deepEqual(drawn,['0','1','2']);assert.equal(handler.cursor,0);assert.equal(handler.scrollCursor,0);
});

const keys=['data','sessionData','sessionData1','sessionData2','coop-profile-lease','coop-progression-v7','coop-progression-v6'];
async function rawRecords() {
  const db=await new Promise((resolve,reject)=>{const q=factory.open('pokerogue-early-local',1);
    q.onupgradeneeded=()=>q.result.createObjectStore('saves');q.onsuccess=()=>resolve(q.result);q.onerror=()=>reject(q.error);});
  const records=await new Promise((resolve,reject)=>{const out={},tx=db.transaction('saves');
    tx.objectStore('saves').openCursor().onsuccess=e=>{const c=e.target.result;if(c){out[c.key]=c.value;c.continue();}};
    tx.oncomplete=()=>resolve(out);tx.onabort=()=>reject(tx.error);});db.close();return records;
}
async function rawWrite(records={}) {
  const db=await new Promise(resolve=>{const q=factory.open('pokerogue-early-local',1);
    q.onupgradeneeded=()=>q.result.createObjectStore('saves');q.onsuccess=()=>resolve(q.result);});
  await new Promise((resolve,reject)=>{const tx=db.transaction('saves','readwrite'),store=tx.objectStore('saves');store.clear();
    for(const [key,value] of Object.entries(records)) store.put(value,key);
    tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});db.close();
}
function systemBytes(scene,{eggs=true}={}) {
  const gd=new api.GameData(scene,{readOnly:true});
  return JSON.stringify({trainerId:123,secretId:456,gender:2,dexData:gd.dexData,
    starterMoveData:{1:[33]},starterEggMoveData:{1:3},voucherCounts:{0:12,1:3,2:2,3:1},
    eggs:eggs?[new api.Egg(1,api.GachaType.SHINY,9,1700000000000)]:[],timestamp:1700000000000},
    (_key,value)=>typeof value==='bigint'?value.toString():value);
}
for (const modeName of ['STARTER_SELECT','EGG_LIST','EGG_GACHA'])
test(`personal ${modeName} uses original GameData/real IDB without writing any personal or solo resources`,async t=>{
  const {p,scene,modes,assigned}=home(t);await settle(p);
  const saved=Object.fromEntries(keys.map(key=>[key,{schema:1,value:key==='data'?systemBytes(scene):'{"preserved":true}',updatedAt:7}]));
  await rawWrite(saved);const before=await rawRecords(),live=scene.gameData;
  localStorage.setItem('settings','{"Player Gender":0}');localStorage.setItem('tutorials','{"kept":true}');
  const localBefore={...localStorage};
  await p.browse(api.Mode[modeName]);
  const call=modes.at(-1);assert.equal(call[0],api.Mode[modeName]);
  const options=call.at(-1);assert.equal(options.readOnly,true);
  assert.notEqual(scene.gameData,live);assert.ok(scene.gameData instanceof api.GameData);
  assert.equal(scene.gameData.trainerId,123);assert.equal(scene.gameData.secretId,456);
  assert.equal(scene.gameData.dexData[1].caughtAttr,149n);assert.equal(scene.gameData.starterEggMoveData[1],3);
  assert.ok(scene.gameData.eggs[0] instanceof api.Egg);assert.equal(scene.gameData.eggs[0].hatchWaves,9);
  assert.deepEqual(scene.gameData.voucherCounts,{0:12,1:3,2:2,3:1});
  assert.equal(await scene.gameData.saveSystem(),false);
  const oldReturn=options.onCancel;oldReturn();await settle(p);assert.equal(scene.gameData,live);
  const count=modes.length;oldReturn();await settle(p);assert.equal(modes.length,count);
  assert.deepEqual(await rawRecords(),before);assert.deepEqual({...localStorage},localBefore);
  assert.deepEqual(assigned,[]);
});

test('absent and corrupt personal data allow return/retry and preserve original record bytes',async t=>{
  const {p,scene,modes}=home(t);await settle(p);
  await rawWrite();await p.browse(api.Mode.EGG_LIST);
  assert.match(modes.at(-1)[1].options[0].label,/尚无个人资料/);assert.deepEqual(await rawRecords(),{});
  await rawWrite({data:{schema:1,value:'broken-json',updatedAt:17}});
  const before=await rawRecords(),live=scene.gameData;
  await p.browse(api.Mode.STARTER_SELECT);
  assert.match(modes.at(-1)[1].options[0].label,/读取失败/);assert.equal(scene.gameData,live);
  assert.deepEqual(await rawRecords(),before);
  await rawWrite({data:{schema:1,value:systemBytes(scene),updatedAt:18}});
  modes.at(-1)[1].options[0].handler();await settle(p);
  assert.equal(modes.at(-1)[0],api.Mode.STARTER_SELECT);
});

test('cancel during real IDB load cannot attach its data or cover a newer home screen',async t=>{
  const {p,scene,modes}=home(t);await settle(p);
  await rawWrite({data:{schema:1,value:systemBytes(scene),updatedAt:18}});
  const live=scene.gameData,browsing=p.browse(api.Mode.EGG_LIST);
  await p.showHome();
  await browsing;await settle(p);
  assert.equal(scene.gameData,live);assert.equal(modes.at(-1)[0],api.Mode.TITLE);
  assert.equal(modes.at(-1)[1].options[0].label,'单人冒险');
});

test('queued original UI transitions serialize and obsolete navigation stays inert after return',async t=>{
  const {p,scene,modes}=home(t);await settle(p);
  const old=modes.at(-1)[1].options,waiting=[];
  scene.ui.setMode=(...args)=>new Promise(resolve=>{modes.push(args);waiting.push(resolve);});
  const finishNext=async()=>{
    for(let i=0;!waiting.length;i++){assert.ok(i<500,'original UI transition must become pending');await new Promise(r=>setTimeout(r,10));}
    waiting.shift()();
  };
  const pending=p.showPersonal();await new Promise(r=>setTimeout(r,0));
  const returning=p.showHome();old[0].handler();await finishNext();await pending;
  // The new home first reads the active profile from IDB. Resolve each actual
  // transition, rather than assuming that read finishes in one timer tick.
  await finishNext();await finishNext();await returning;
  assert.equal(modes.at(-1)[1].options[0].label,'单人冒险');
});

test('home Menu key uses its return path and never opens the solo save/gacha menu',async t=>{
  const {p,scene}=home(t);await settle(p);await p.showPersonal();
  scene.isButtonPressed=b=>b===api.Button.MENU;scene.getCurrentPhase=()=>p;
  scene.ui.getMode=()=>api.Mode.STARTER_SELECT;
  scene.ui.processInput=()=>false;
  scene.ui.setOverlayMode=()=>assert.fail('home must not open the writable solo menu');
  api.BattleScene.prototype.checkInput.call(scene);await settle(p);
  assert.equal(p.originalData,undefined);
});

test('starter catalogue owns Menu before home navigation when its imported filter is available',async t=>{
  const {p,scene}=home(t);await settle(p);await p.showPersonal();
  const calls=[];scene.isButtonPressed=b=>b===api.Button.MENU;scene.getCurrentPhase=()=>p;
  scene.ui.getMode=()=>api.Mode.STARTER_SELECT;scene.ui.processInput=button=>{calls.push(button);return true;};
  scene.ui.setOverlayMode=()=>assert.fail('catalogue must not open the solo menu');
  let homeCalls=0;p.showHome=()=>{homeCalls++;};
  assert.equal(api.BattleScene.prototype.checkInput.call(scene),true);
  assert.deepEqual(calls,[api.Button.MENU]);assert.equal(homeCalls,0);
});

test('pokedex detail adapter reads shared IVs and egg moves while keeping candy and ribbons personal',async t=>{
  const {p,scene}=home(t);await settle(p);
  const own=new api.GameData(scene,{readOnly:true}),shared=Object.create(own);
  shared.dexData=structuredClone(own.dexData);
  shared.starterEggMoveData={...own.starterEggMoveData,[api.getPokemonSpecies(25).getRootSpeciesId()]:15};
  shared.dexData[25]={...shared.dexData[25],seenAttr:149n,caughtAttr:149n,natureAttr:2,ivs:[31,30,29,28,27,26]};
  const before=JSON.parse(own.captureSystemData());delete before.timestamp;
  const detail=api.buildPokedexDetails(api.getPokemonSpecies(25),shared,own);
  assert.equal(detail.caught,true);assert.deepEqual(detail.ivs,[31,30,29,28,27,26]);
  assert.equal(detail.candy.eligible,false);assert.equal(detail.ribbons[0].unlocked,false);
  assert.ok(detail.eggMoves.length);assert.equal(detail.eggMoves.every(move=>move.unlocked),true);
  assert.ok(detail.tmMoves.length);assert.ok(detail.levelMoves.length);
  const after=JSON.parse(own.captureSystemData());delete after.timestamp;
  assert.deepEqual(after,before);
  assert.equal(own.dexData[25].caughtAttr,0n);
});

test('evolution records follow current branches and form links without changing personal or shared data',async t=>{
 const {p,scene}=home(t);await settle(p);
 const own=new api.GameData(scene,{readOnly:true}),shared=Object.create(own);
 shared.dexData=structuredClone(own.dexData);
 const before=JSON.stringify(shared.dexData,(_k,v)=>typeof v==='bigint'?v.toString():v);
 const bulb=api.evolutionEntries(api.getPokemonSpecies(1),0,shared);
 assert.deepEqual(bulb.map(e=>e.species.speciesId),[2]);assert.match(bulb[0].description,/16/);
 const ivy=api.evolutionEntries(api.getPokemonSpecies(2),0,shared);
 assert.deepEqual(ivy.map(e=>e.species.speciesId),[1,3]);
 const eevee=api.evolutionEntries(api.getPokemonSpecies(133),0,shared);
 assert.equal(new Set(eevee.map(e=>e.species.speciesId)).size,8);
 assert.ok(eevee.some(e=>e.description.includes('70')));
 assert.ok(eevee.some(e=>e.description.includes(api.i18next.t('modifierType:EvolutionItem.THUNDER_STONE'))));
 assert.equal(eevee.every(e=>e.unlocked===false),true);
 assert.ok(api.evolutionFamily(133).includes(700));
 assert.equal(JSON.stringify(shared.dexData,(_k,v)=>typeof v==='bigint'?v.toString():v),before);
});

test('habitats preserve live pool tiers, ALL/time rows and level-tree intervals without mutating the pools',()=>{
 const custom={0:{0:{[-1]:[{1:[10],7:[11],10:[12]}],1:[10]},5:{3:[25]}}};
 const before=JSON.stringify(custom),index=api.buildHabitatIndex(custom);
 assert.deepEqual([...index.get(10)].sort((a,b)=>a.max-b.max).map(r=>[r.min,r.max,r.timesOfDay]),[[1,6,[-1]],[1,Infinity,[1]]]);
 assert.equal(index.get(11)[0].max,9);assert.equal(index.get(25)[0].tier,5);
 assert.deepEqual(index.get(25)[0].timesOfDay,[3]);assert.equal(JSON.stringify(custom),before);
 const live=api.buildHabitatIndex();assert.ok(live.size>100);
 const rows=api.habitatEntries(10,live);assert.ok(rows.length);
 for(const row of rows){assert.ok(api.biomePokemonPools[row.biome][row.tier]);assert.ok(row.timesOfDay.length);}
 assert.equal(rows.every(r=>r.description.includes(api.i18next.t('pokedexLegacy:poolNote'))),true);
});

test('all evolution descriptions are read-only and preserve exact old conditions rather than newer rules',()=>{
 let count=0;
 for(const [from,evos] of Object.entries(api.pokemonEvolutions))for(const [index,evo]of evos.entries()){
  if(!evo.condition)continue;count++;
  const saved=evo.condition.predicate;evo.condition.predicate=()=>{throw Error('PREDICATE_MUST_NOT_EXECUTE');};
  try{
   const text=api.evolutionConditionDescription(Number(from),index);
   assert.equal(text.includes(api.i18next.t('pokedexLegacy:extraCondition')),false,`${from}:${index}`);
   assert.equal(/undefined|\{\{|pokedexLegacy:|modifierType:/.test(text),false,text);
  }finally{evo.condition.predicate=saved;}
 }
 assert.equal(count,115);
 const describe=(from,to)=>api.pokemonEvolutions[from].flatMap((e,i)=>e.speciesId===to?[api.evolutionConditionDescription(from,i)]:[]).join('\n');
 assert.match(describe(133,700),/70/);assert.ok(describe(133,700).includes(api.i18next.t('pokemonInfo:type.fairy')));
 assert.ok(describe(133,196).includes(api.i18next.t('biome:day')));assert.equal(describe(133,196).includes(api.i18next.t('biome:dawn')),false);
 assert.match(describe(206,982),/1\/4/);assert.ok(describe(290,292).includes(api.i18next.t('pokedexLegacy:pokeball')));
 assert.equal(describe(112,464),''); // Protector is only a comment, not a condition.
});

test('all registered battle forms expose trigger descriptions and previews keep shared unlocks personal',async t=>{
 const {p,scene}=home(t);await settle(p);const own=new api.GameData(scene,{readOnly:true});
 const before=JSON.parse(own.captureSystemData());delete before.timestamp;
 for(const [id,changes]of Object.entries(api.pokemonFormChanges)){
  const species=api.getPokemonSpecies(Number(id)),rows=api.formEntries(species,own);
  assert.equal(rows.length,species.forms.length);
  for(const [i,change]of changes.entries()){
   const text=api.formChangeDescription(Number(id),i,change);
   assert.ok(text.length);assert.equal(/undefined|\{\{|modifierType:|pokedexLegacy:/.test(text),false,text);
  }
 }
 const zard=api.getPokemonSpecies(6),rows=api.formEntries(zard,own);
 const mega=rows.find(row=>zard.forms[row.formIndex].formKey==='mega-x');
 assert.ok(mega);assert.ok(mega.description.includes(api.i18next.t('modifierType:FormChangeItem.CHARIZARDITE_X')));
 const model=api.buildPokedexDetails(zard,own,own,mega.formIndex);
 assert.equal(model.baseStats[1],130);assert.equal(model.types[1],15); // Mega X Attack / Dragon.
 const after=JSON.parse(own.captureSystemData());delete after.timestamp;assert.deepEqual(after,before);
});

test('candy menu captures Menu so a save or confirmation cannot navigate behind its overlay',async t=>{
  const {p,scene}=home(t);await settle(p);
  scene.isButtonPressed=b=>b===api.Button.MENU;scene.getCurrentPhase=()=>p;
  scene.ui.getHandler=()=>({captureMenuInput:true});scene.ui.getMode=()=>api.Mode.OPTION_SELECT;
  const calls=[];scene.ui.processInput=button=>{calls.push(button);return false;};
  p.showHome=()=>assert.fail('an active candy menu owns M');
  assert.equal(api.BattleScene.prototype.checkInput.call(scene),true);assert.deepEqual(calls,[api.Button.MENU]);
});

test('original solo Title keeps game/slot options and gains a root return',async t=>{
  const {scene,modes,p}=home(t);await settle(p);
  const before=await rawRecords();assert.equal(await api.updateUserInfo(),true);
  new api.TitlePhase(scene).showOptions();
  assert.equal(modes.at(-1)[0],api.Mode.TITLE);
  const options=modes.at(-1)[1].options;
  assert.ok(options.length>=3);assert.equal(options.at(-1).label,'返回初始界面');
  assert.deepEqual(scene.gameData,{unchanged:true});
  assert.deepEqual(await rawRecords(),before);
});

test('real original cooperative resume consumes the deliberate metadata route; fresh overrides even explicit recovery',async t=>{
  const {p:homePhase,scene}=home(t);await settle(homePhase);
  const store=createPlayStorage(),origin=location.origin,session={id:'previous',isCurrent:()=>true};
  await store.beginSession(origin,session);await store.saveSeat(origin,{roomId:'ABC123',seat:1,token:'kept-locally'},session);
  await store.pauseSession(origin,session);localStorage.setItem('coop-play-auto-resume-paused','1');
  const sent=[],p=new api.CoopPlayPhase(scene);p.send=m=>sent.push(m);p.setStatus=()=>{};
  location.search='?fresh=1&resumeRoom=ABC123&resumeSeat=1';await p.tryResume();
  assert.deepEqual(sent,[]);assert.equal(await store.loadSeat(origin),null);
  location.search='?resumeRoom=ABC123&resumeSeat=1';await p.tryResume();
  assert.deepEqual(sent,[{type:'resumeSeat',roomId:'ABC123',resumeToken:'kept-locally'}]);
  assert.equal(p.seat,1);assert.equal(localStorage.getItem('coop-play-auto-resume-paused'),null);
});

test('solo entry goes through original login and Title, without constructing a cooperative room',async t=>{
  const {p,assigned,modes,scene}=home(t);await settle(p);
  modes.at(-1)[1].options[0].handler();assert.deepEqual(assigned,['/?solo=1']);
  assert.deepEqual(scene.gameData,{unchanged:true});
});

test('real IDB conscious recovery lists own metadata only; paused seat and outbox stay paused until selection',async t=>{
  const {p,assigned,modes}=home(t);await settle(p);
  const store=createPlayStorage(),origin=location.origin,old={id:'old',isCurrent:()=>true};
  await store.beginSession(origin,old);
  await store.saveSeat(origin,{roomId:'ABC123',seat:0,token:'private-token',runId:'run'},old);
  await store.saveSeat('http://other',{roomId:'OTHER1',seat:1,token:'other-private'});
  const action={roomId:'ABC123',actionId:'action',expectedRevision:2};await store.saveAction(origin,0,action);
  await store.pauseSession(origin,old);
  assert.deepEqual(await store.listSeats(origin),[{roomId:'ABC123',seat:0,runId:'run'}]);
  assert.equal(await store.loadSeat(origin),null);
  modes.at(-1)[1].options[2].handler();await settle(p);
  const cards=modes.at(-1);assert.equal(cards[0],api.Mode.SAVE_SLOT);
  assert.equal(cards[3].rows[0].roomId,'ABC123');assert.equal(cards[3].rows[0].token,undefined);
  cards[2](0);await settle(p);
  const options=modes.at(-1)[1].options;options[0].handler();
  assert.deepEqual(assigned,['/coop-play.html?resumeRoom=ABC123&resumeSeat=0']);
  assert.equal(await store.loadSeat(origin),null);
  assert.equal(await store.resumeSession(origin,{id:'stale',isCurrent:()=>false},'ABC123',0),null);
  const session={id:'chosen',isCurrent:()=>true};
  assert.equal((await store.resumeSession(origin,session,'ABC123',0)).token,'private-token');
  assert.deepEqual(await store.pendingActions(origin,'ABC123',0),[action]);
  assert.deepEqual(await store.pendingActions(origin,'NEW123',0),[]);
});

function renderPort() {
  return {visible:false,text:'',setVisible(v){this.visible=v;return this;},setText(v){this.text=v;return this;},
    setFrame(v){this.frame=v;return this;},setScale(){return this;},setOrigin(){return this;},
    setPosition(){return this;},clearTint(){this.tint=null;},setTint(v){this.tint=v;},setInteractive(){},on(){},off(){}};
}
test('the open catalogue consumes input before the underlying starter selector',async t=>{
  const {scene,p}=home(t);await settle(p);
  const h=new api.StarterSelectUiHandler(scene),keys=[];
  Object.assign(h,{active:true,starterSelectOptions:{readOnly:true},statsMode:false,
    browser:{processInput(button){keys.push(button);return true;}}});
  const buttons=[api.Button.ACTION,api.Button.CANCEL,api.Button.SUBMIT,api.Button.RIGHT];
  for(const button of buttons)assert.equal(h.processInput(button),true);
  assert.deepEqual(keys,buttons);assert.equal(h.statsMode,false);
  h.browser.processInput=()=>false;
  assert.equal(h.processInput(api.Button.SUBMIT),false,'closed catalogue restores read-only controls');
});

test('original readonly Starter opens, shows owned IVs, blocks add/start/move editing and tears down asset callback',async t=>{
  const {scene,p}=home(t);await settle(p);scene.ui.playSelect=()=>{};
  const gd=new api.GameData(scene,{readOnly:true});scene.gameData=gd;
  const h=new api.StarterSelectUiHandler(scene),species=api.getPokemonSpecies(1),ivCalls=[],icon=renderPort();
  // This test covers the legacy selector after closing the catalogue. The native
  // catalogue renderer, input and purchases are exercised in starter-browser-ui.
  h.createBrowser=()=>({open(){},processInput:()=>false,destroy(){}});
  Object.assign(h,{genSpecies:[[species]],starterSelectGenIconContainers:[{getAt:()=>icon}],
    startLabel:renderPort(),valueLimitLabel:renderPort(),starterSelectContainer:renderPort(),
    startCursorObj:renderPort(),pokemonSprite:renderPort(),statsContainer:{...renderPort(),updateIvs:ivs=>ivCalls.push(ivs)},
    starterGens:[],starterCursors:[],starterAttr:[],starterNatures:[],starterMovesets:[],starterIcons:[],collectionProgressText:renderPort(),starterIcons:[],collectionProgressText:renderPort(),
    setCursor(){},setGenMode(){},speciesStarterDexEntry:gd.dexData[1],genMode:false,statsMode:false});
  let submits=0,changes=0,cancels=0;
  assert.equal(h.show([()=>submits++,{readOnly:true,onChange:()=>changes++,onCancel:()=>cancels++}]),true);
  assert.equal(h.startLabel.visible,false);assert.equal(h.valueLimitLabel.visible,false);
  assert.equal(h.processInput(api.Button.ACTION),true);assert.equal(h.statsMode,true);
  assert.deepEqual(ivCalls[0],gd.dexData[1].ivs);
  assert.equal(h.processInput(api.Button.SUBMIT),false);assert.equal(h.tryStart(true),false);
  h.notifyStarterChange();assert.equal(changes,0);assert.equal(submits,0);assert.deepEqual(h.starterGens,[]);
  h.processInput(api.Button.CANCEL);h.processInput(api.Button.CANCEL);assert.equal(cancels,1);
  const cancelled={value:false};h.assetLoadCancelled=cancelled;h.clear();assert.equal(cancelled.value,true);
  assert.equal(h.processInput(api.Button.ACTION),false);assert.equal(h.tryStart(),false);
  gd.dexData[1].caughtAttr=0n;gd.dexData[1].seenAttr=0n;
  h.show([()=>submits++,{readOnly:true}]);assert.equal(icon.tint,0);h.clear();
});

test('original EggList handles empty and 99 owned eggs, navigation and return without any write',async t=>{
  const {scene,p}=home(t);await settle(p);scene.ui.bringToTop=()=>{};scene.ui.playSelect=()=>{};
  scene.gameData={eggs:[]};scene.add={sprite:()=>renderPort()};
  const icons=[];const h=new api.EggListUiHandler(scene);
  Object.assign(h,{eggListContainer:renderPort(),eggListIconContainer:{add:v=>icons.push(v),getAt:i=>icons[i],getAll:()=>icons,removeAll:()=>icons.splice(0)},
    iconAnimHandler:{addOrUpdate(){},removeAll(){}},cursorObj:renderPort(),eggSprite:renderPort(),
    eggNameText:renderPort(),eggDateText:renderPort(),eggHatchWavesText:renderPort(),eggGachaInfoText:renderPort(),cursor:-1});
  let returns=0;h.show([{onCancel:()=>returns++}]);
  assert.equal(h.eggSprite.visible,false);assert.match(h.eggNameText.text,/暂无/);
  for(const b of [api.Button.UP,api.Button.DOWN,api.Button.LEFT,api.Button.RIGHT])h.processInput(b);
  assert.equal(h.setCursor(0),false);h.processInput(api.Button.CANCEL);assert.equal(returns,1);h.clear();
  scene.gameData.eggs=Array.from({length:99},(_,i)=>new api.Egg(i+1,api.GachaType.SHINY,9,1700000000000));
  const before=JSON.stringify(scene.gameData.eggs);h.show([{onCancel:()=>returns++}]);
  assert.equal(icons.length,99);assert.equal(h.eggSprite.visible,true);
  for(let n=0;n<8;n++)h.processInput(api.Button.DOWN);
  for(let n=0;n<10;n++)h.processInput(api.Button.RIGHT);
  assert.equal(h.cursor,98);assert.equal(h.setCursor(99),false);assert.ok(h.eggNameText.text.includes('Egg'));
  h.processInput(api.Button.CANCEL);h.clear();assert.equal(h.processInput(api.Button.CANCEL),false);
  assert.equal(returns,2);assert.equal(JSON.stringify(scene.gameData.eggs),before);
});

test('original Gacha displays each existing voucher count while every spending path stays inert in readonly and after clear',async t=>{
  const {scene,p}=home(t);await settle(p);const messages=[];scene.ui.showText=t=>messages.push(t);scene.ui.bringToTop=()=>{};
  scene.gameData={voucherCounts:{0:12,1:3,2:2,3:1},eggs:[]};
  const h=new api.EggGachaUiHandler(scene),counts=Array.from({length:4},()=>renderPort());
  Object.assign(h,{voucherCountLabels:counts,eggGachaContainer:renderPort(),eggGachaOptionsContainer:renderPort(),
    gachaContainers:[],setGachaCursor(){}});
  let returns=0;h.show([{readOnly:true,onCancel:()=>returns++}]);
  assert.deepEqual(counts.map(c=>c.text),['12','3','2','1']);assert.equal(h.eggGachaOptionsContainer.visible,false);
  assert.match(messages[0],/仅供查看/);
  const before=JSON.stringify(scene.gameData);
  for(let n=0;n<6;n++){h.cursor=n;h.processInput(api.Button.ACTION);h.consumeVouchers(n%4,1);h.pull(25);}
  assert.equal(JSON.stringify(scene.gameData),before);h.processInput(api.Button.CANCEL);assert.equal(returns,1);
  h.clear();h.pull();h.consumeVouchers(0,1);assert.equal(h.processInput(api.Button.CANCEL),false);
  assert.equal(JSON.stringify(scene.gameData),before);assert.equal(returns,1);
  // The normal solo handler still spends its own existing vouchers after show.
  scene.enableTutorials=false;h.show([]);h.consumeVouchers(0,1);
  assert.equal(scene.gameData.voucherCounts[0],11);
});

test('legacy personal data keeps original defaults; structurally corrupt JSON is refused without replacement',async t=>{
  const {scene,p,modes}=home(t);await settle(p);
  const dex=new api.GameData(scene,{readOnly:true}).dexData;
  const legacy=JSON.stringify({trainerId:3,secretId:4,dexData:dex},(_k,v)=>typeof v==='bigint'?v.toString():v);
  await rawWrite({data:{schema:1,value:legacy,updatedAt:5}});
  await p.browse(api.Mode.EGG_GACHA);assert.deepEqual(scene.gameData.voucherCounts,{0:0,1:0,2:0,3:0});
  assert.deepEqual(scene.gameData.eggs,[]);await p.showHome();
  await rawWrite({data:{schema:1,value:'{}',updatedAt:6}});const before=await rawRecords();
  await p.browse(api.Mode.STARTER_SELECT);assert.match(modes.at(-1)[1].options[0].label,/读取失败/);
  assert.deepEqual(await rawRecords(),before);
});


test('returning home hides the battle backdrop, combatants and HUD while preserving menu and explicit solo navigation',async t=>{
 const {scene,p,modes,assigned}=home(t);const view=()=>({visible:true,setVisible(value){this.visible=value;}});
 scene.field=view();scene.fieldUI=view();scene.arenaBg=view();scene.uiContainer=view();
 await p.showHome();await settle(p);
 assert.equal(scene.field.visible,false);assert.equal(scene.fieldUI.visible,false);assert.equal(scene.arenaBg.visible,false);
 assert.equal(scene.uiContainer.visible,true);assert.equal(modes.at(-1)[0],api.Mode.TITLE);
 modes.at(-1)[1].options[0].handler();assert.deepEqual(assigned,['/?solo=1']);
});


test('deleting recovery cannot strand bound eggs, while an unrelated run can still be removed',async t=>{
  const {p,modes}=home(t);await settle(p);
  p.activeProfile='egg-profile';p.profileName='小智';
  p.repository=()=>({read:async()=>({eggRun:{sourceRunId:'egg-run',eggs:[{id:123,timestamp:1}]},deferredHatches:[]})});
  const store=createPlayStorage(),origin=location.origin;
  await store.saveSeat(origin,{roomId:'BOUND1',seat:0,runId:'egg-run',profileId:'egg-profile',token:'reserved-token'});
  await store.saveSeat(origin,{roomId:'OTHER1',seat:0,runId:'other-run',profileId:'egg-profile',token:'other-token'});
  await p.showRecovery();await settle(p);modes.at(-1)[2](0);await settle(p);
  modes.at(-1)[1].options.find(o=>o.label==='删除本机续连记录').handler();await settle(p);
  assert.equal(modes.at(-1)[0],api.Mode.CONFIRM);modes.at(-1)[1]();await settle(p);
  assert.equal((await store.listSeats(origin)).length,2);
  await p.showRecovery();await settle(p);modes.at(-1)[2](1);await settle(p);
  modes.at(-1)[1].options.find(o=>o.label==='删除本机续连记录').handler();await settle(p);
  modes.at(-1)[1]();await settle(p);
  assert.deepEqual((await store.listSeats(origin)).map(s=>s.roomId),['BOUND1']);
  assert.equal((await store.resumeSession(origin,{id:'resume-bound',isCurrent:()=>true},'BOUND1',0)).token,'reserved-token');
});

for(const legacy of [false,true])
test(`home abandons an offline ${legacy?'legacy':'bound'} adventure and retries a failed write before deleting its seat`,async t=>{
  const {p,modes}=home(t);await settle(p);
  p.activeProfile='egg-profile';p.profileName='小智';
  let saved={revision:0,grantLedger:[],eggRun:{sourceRunId:'egg-run',eggs:[{id:123,timestamp:1}]},
    deferredHatches:[{sourceRunId:'egg-run',eggId:123,eggTimestamp:1,state:'waiting-terminal',terminal:null}]};
  let fail=true;
  p.repository=()=>({read:async()=>structuredClone(saved),acquire:async()=>({}),release:async()=>{},
    save:async(_pid,revision,_lease,mutation)=>{
      assert.equal(revision,saved.revision);
      if(fail)throw Error('disk failed');
      saved={...mutation(structuredClone(saved)),revision:revision+1};return saved;
    }});
  const store=createPlayStorage(),origin=location.origin;
  await store.saveSeat(origin,{roomId:'BOUND1',seat:0,...(legacy?{}:{runId:'egg-run'}),profileId:'egg-profile',token:'reserved-token'});
  const abandon=async()=>{
    await p.showRecovery();await settle(p);modes.at(-1)[2](0);await settle(p);
    modes.at(-1)[1].options.find(o=>o.label==='放弃本局（按失败结算）').handler();await settle(p);
    modes.at(-1)[1]();await settle(p);
  };
  await abandon();assert.equal((await store.listSeats(origin)).length,1);assert.ok(saved.eggRun);
  fail=false;await abandon();
  assert.equal((await store.listSeats(origin)).length,0);assert.equal(saved.eggRun,null);
  assert.deepEqual(saved.deferredHatches[0].terminal,{result:'defeat',receiptId:'coop-abandon:egg-run'});
  // Credentials can already be missing while a profile still owns eggs.
  saved.eggRun={sourceRunId:'orphan-run',eggs:[{id:124,timestamp:2}]};
  saved.deferredHatches.push({sourceRunId:'orphan-run',eggId:124,eggTimestamp:2,state:'waiting-terminal',terminal:null});
  await p.showRecovery();await settle(p);
  modes.at(-1)[1].options.find(o=>o.label==='放弃无法恢复的联机').handler();await settle(p);
  modes.at(-1)[1]();await settle(p);
  assert.equal(saved.eggRun,null);
  assert.deepEqual(saved.deferredHatches[1].terminal,{result:'defeat',receiptId:'coop-abandon:orphan-run'});
});
