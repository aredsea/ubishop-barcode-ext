/* 팝업 렌더·조작 검증용. 모든 chrome API와 계정·키는 가짜이며 외부 호출하지 않는다. */
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const ROOT=path.resolve(__dirname,'..'),port=Number(process.argv[2]||5198);
const mock=String.raw`(()=>{
 const q=new URLSearchParams(location.search),listeners=[];
 const data={ubAccounts:q.has('empty')?[]:[{id:'one',userid:'test-shop',alias:'쇼핑몰'},{id:'two',userid:'test-store',alias:'매장'}],ubCatalogAccount:q.has('empty')?'':'test-shop',ubCatalogEnabled:!q.has('empty'),ubClaudeModel:q.has('legacy')?'claude-previous-test':'claude-sonnet-5-5',ubClaudeKey:q.has('saved')?'test-only-placeholder':''};
 function show(){let e=document.getElementById('preview-state');if(!e){e=document.createElement('pre');e.id='preview-state';e.hidden=true;document.body.append(e)}e.textContent=JSON.stringify({hasKey:!!data.ubClaudeKey,model:data.ubClaudeModel,enabled:data.ubCatalogEnabled,account:data.ubCatalogAccount,writes})}
 const writes=[];function storage(obj,area){return{get:(keys,cb)=>{const r=Array.isArray(keys)?Object.fromEntries(keys.map(k=>[k,obj[k]])):typeof keys==='string'?{[keys]:obj[keys]}:{...keys,...Object.fromEntries(Object.keys(keys||{}).filter(k=>k in obj).map(k=>[k,obj[k]]))};if(cb)queueMicrotask(()=>cb(r));return Promise.resolve(r)},set:(patch,cb)=>{const change={};for(const [k,v]of Object.entries(patch)){change[k]={oldValue:obj[k],newValue:v};obj[k]=v}if(area==='local')writes.push(Object.keys(patch));for(const fn of listeners)fn(change,area);show();if(cb)queueMicrotask(cb);return Promise.resolve()},remove:(key,cb)=>{delete obj[key];show();if(cb)queueMicrotask(cb);return Promise.resolve()}}}
 window.chrome={storage:{local:storage(data,'local'),session:storage({},'session'),onChanged:{addListener:fn=>listeners.push(fn)}},runtime:{lastError:null,getManifest:()=>({version:'4.6.7'}),getURL:p=>'https://example.invalid/'+p,onUpdateAvailable:{addListener(){}},sendMessage:async()=>({ok:true})},tabs:{query:async()=>[],create:()=>{},},scripting:{executeScript:async()=>[]}};show();
})();`;
http.createServer((req,res)=>{
 const pathname=new URL(req.url,'http://localhost').pathname;
 if(pathname==='/mock.js'){res.setHeader('Content-Type','text/javascript; charset=utf-8');return res.end(mock)}
 if(pathname==='/popup.html'){res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(fs.readFileSync(path.join(ROOT,'popup/popup.html'),'utf8').replace('<script src="popup.js">','<script src="/mock.js"></script><script src="popup.js">'))}
 if(!['/popup.css','/popup.js','/catalog-settings.js'].includes(pathname)){res.statusCode=404;return res.end('Not found')}
 res.setHeader('Content-Type',pathname.endsWith('.css')?'text/css; charset=utf-8':'text/javascript; charset=utf-8');res.end(fs.readFileSync(path.join(ROOT,'popup',pathname.slice(1))));
}).listen(port,'127.0.0.1',()=>console.log('Popup preview http://127.0.0.1:'+port+'/popup.html'));
