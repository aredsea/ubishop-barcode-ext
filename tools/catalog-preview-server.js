/* 로컬 UI 검증 전용. 실제 유비샵·Claude 호출이나 자격증명은 사용하지 않는다. */
const http=require('node:http'), fs=require('node:fs'), path=require('node:path');
const ROOT=path.resolve(__dirname,'..'), PORT=Number(process.argv[2]||5197);
const mock=String.raw`(()=>{
 const calls=[];function log(m){calls.push(m.action);document.getElementById('test-log').textContent=JSON.stringify(calls)}
 function image(){const c=document.createElement('canvas');c.width=160;c.height=160;const x=c.getContext('2d');x.fillStyle='#fff';x.fillRect(0,0,160,160);x.strokeStyle='#c19a4e';x.lineWidth=12;x.beginPath();x.arc(80,85,42,0,Math.PI*2);x.stroke();return c.toDataURL('image/png')}
 const products=Array.from({length:102},(_,i)=>({seq:String(i+1),code:'TEST-'+(i+1),name:'검증용 반지 '+(i+1),spec:'테스트 데이터',vendor:'검증용',image:'http://ubdstore.ubshop.biz/upload/catalog/test_'+i+'.jpg',url:'http://ubdstore.ubshop.biz/master/item/masterItemModifyForm.do?tcode=master_item&seq='+(i+1)}));
 window.chrome={runtime:{lastError:null,sendMessage:(m,cb)=>{log(m);setTimeout(()=>{if(m.action==='status'||m.action==='connect')return cb({ok:true,enabled:true,configured:true,ready:true,vision:true});if(m.action==='image')return cb({ok:true,data:image()});if(m.action==='cancel')return cb({ok:true});if(m.action==='search'){if(m.query==='로그인만료')return cb({ok:false,error:'LOGIN_REQUIRED'});if(m.query==='없음')return cb({ok:true,total:0,products:[],page:1});return cb({ok:true,products:products.slice((m.page-1)*100,m.page*100),total:products.length,page:m.page})}if(m.action==='vision')return cb({ok:true,matches:m.candidates.slice(0,3).map((c,i)=>({seq:c.seq,score:94-i*12,reason:['스톤 배열과 링 형태가 비슷해요','중앙 세팅과 밴드 윤곽이 비슷해요','전체 실루엣이 비슷한 대안이에요'][i]}))});cb({ok:false,error:'테스트 오류'})},m.action==='vision'?1200:15)}}};
})();`;
http.createServer((req,res)=>{
 const u=new URL(req.url,'http://localhost');let rel=u.pathname;
 if(rel==='/mock.js'){res.setHeader('Content-Type','text/javascript; charset=utf-8');return res.end(mock)}
 if(rel==='/preview.html'){
  const html=fs.readFileSync(path.join(ROOT,'pages/catalog.html'),'utf8').replace('href="catalog.css"','href="/pages/catalog.css"').replace('src="../src/catalog-core.js"','src="/src/catalog-core.js"').replace('src="catalog.js"','src="/pages/catalog.js"').replace('<script src="/pages/catalog.js">','<pre id="test-log" hidden></pre><script src="/mock.js"></script><script src="/pages/catalog.js">');
  res.setHeader('Content-Type','text/html; charset=utf-8');return res.end(html);
 }
 let file;
 if(['/src/catalog-core.js','/pages/catalog.css','/pages/catalog.js'].includes(rel))file=path.join(ROOT,rel);
 if(['/ubishop/','/ubishop/index.html','/ubishop/style.css','/ubishop/portal.js'].includes(rel))file=path.join(ROOT,'../d102-atelier',rel.endsWith('/')?rel+'index.html':rel);
 if(!file||!fs.existsSync(file)){res.statusCode=404;return res.end('Not found')}
 res.setHeader('Content-Type',file.endsWith('.js')?'text/javascript; charset=utf-8':file.endsWith('.css')?'text/css; charset=utf-8':'text/html; charset=utf-8');res.end(fs.readFileSync(file));
}).listen(PORT,'127.0.0.1',()=>console.log('catalog preview http://127.0.0.1:'+PORT+'/preview.html'));
