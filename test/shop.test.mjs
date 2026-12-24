import test from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import os from 'node:os';
import net from 'node:net';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {startPanel} from './helpers.mjs';
import {recipe, RECIPES} from '../src/shop-catalog.mjs';
import {bundled} from '../src/shop-lock.mjs';
import {callShop, createShelf, createShopEngine, freePort, SHOP_SOCKET} from '../src/shop.mjs';
import {workerServer} from '../scripts/shop-worker.mjs';

const cid='7'.repeat(64);
const payloadFor=({id,port,secret})=>({id,port,...(secret?{password:'only-a-test-123456'}:{}),tag:bundled[id].tag,digest:bundled[id].digest});
const payload=payloadFor(recipe('kuma'));
function fake({badStart,info,existing,preflight}={}) {
  const calls=[], state=new Map();
  const docker=async args=>{
    calls.push(args);
    const [cmd,op]=args;
    if(cmd==='info')return info || '["name=rootless"]|28.1.0';
    if(cmd==='container'&&op==='ls')return args.includes('label=io.litepanel.shop=1')?
      [...state.values()].map(row=>row.join('|')).join('\n'):'';
    if(cmd==='container'&&op==='create') {
      const label=name=>args.find(v=>v.startsWith('io.litepanel.shop.'+name+'=')).split('=')[1];
      state.set(cid,[cid,args[args.indexOf('--name')+1],'created',label('tag'),label('port'),label('digest')]);
      return cid+'\n';
    }
    if(cmd==='container'&&op==='start'){
      if(badStart)throw Error('fail');
      state.get(args[2])[2]='running';
    }
    if(cmd==='container'&&op==='stop')state.get(args[2])[2]='exited';
    if(cmd==='volume'&&op==='ls'&&existing)return 'litepanel-kuma-data0';
    if(cmd==='volume'&&op==='inspect')return 'someone-else';
    return '';
  };
  return {calls,state,engine:createShopEngine({docker,copy:async()=>{},arch:'x64',probe:preflight|| (async()=>{})})};
}
test('商店：所有镜像按精确摘要部署，回环绑定，无特权、宿主路径和共享套接字',async()=>{
  assert.equal(RECIPES.length,20);
  for(const app of RECIPES) {
    const {engine,calls}=fake();
    const body=payloadFor(app);
    const result=await engine({op:'install',payload:body});
    assert.equal(result.ok,true);
    const args=calls.find(a=>a[1]==='create'&&a[0]==='container');
    assert.ok(args.includes('127.0.0.1:'+app.port+':'+app.target));
    assert.equal(args.at(app.id==='redis'?-3:-1),app.image+'@'+body.digest);
    assert.ok(!args.join(' ').includes('only-a-test-123456'));
    assert.doesNotMatch(args.join(' '),/latest|privileged|docker\.sock|type=bind|--pid=host/);
    assert.equal(args.filter(v=>v.startsWith('type=volume,')).length,app.mounts.length);
    assert.equal((await engine({op:'list'})).containers[app.id].state,'running');
    await assert.rejects(engine({op:'install',payload:body}),/已安装/);
  }
});
test('商店：非 Rootless、旧版 Docker、伪造版本、任意参数、越界端口都无法安装',async()=>{
  for(const info of ['[]|29.0.0','["name=rootless"]|27.1']){
    const {engine,calls}=fake({info});
    await assert.rejects(engine({op:'install',payload}),/Rootless/);
    assert.equal(calls.length,1);
  }
  const {engine,calls}=fake();
  for(const patch of [{id:'../x'},{image:'arbitrary'},{digest:'sha256:'+'0'.repeat(64)},{tag:'latest'},{tag:'0.0.1'},{port:987},{port:18001.5},{port:19000}]){
    await assert.rejects(engine({op:'install',payload:{...payload,...patch}}));
  }
  await assert.rejects(engine({op:'exec',payload}));
  assert.equal(calls.some(a=>a[0]==='image'),false);
});
test('商店：同名外部卷拒绝复用，失败仅清理本次新容器',async()=>{
  const conflict=fake({existing:true});
  await assert.rejects(conflict.engine({op:'install',payload}),/不属于/);
  const {engine,calls}=fake({badStart:true});
  await assert.rejects(engine({op:'install',payload}),/已撤销/);
  assert.deepEqual(calls.filter(a=>a.includes('rm')),[['container','rm',cid]]);
});
test('商店：并发安装互斥、端口冲突时不拉取镜像',async()=>{
  const srv=net.createServer().listen(0,'127.0.0.1');
  await once(srv,'listening');
  try{
    const {engine,calls}=fake({preflight:()=>freePort(srv.address().port)});
    const running=engine({op:'install',payload});
    await assert.rejects(engine({op:'install',payload}),/正在执行/);
    await assert.rejects(running,/端口已占用/);
    assert.equal(calls.some(a=>a[0]==='image'),false);
  }finally{srv.close();}
});
test('商店：缓存合并并发请求，同版本摘要漂移或离线时保留上次核验值',async()=>{
  let calls=0,t=1;
  const shelf=createShelf({now:()=>t,resolve:async()=>{
    calls++;
    if(calls===3)throw Error('secret');
    return {...bundled.kuma,digest:calls===2?'sha256:'+'f'.repeat(64):payload.digest};
  }});
  await Promise.all([shelf.check('kuma'),shelf.check('kuma')]);
  await shelf.check('kuma');
  assert.equal(calls,1);
  t+=3600001;
  await shelf.check('kuma');
  assert.match(shelf.get(recipe('kuma')).warning,/摘要/);
  t+=61000;
  await shelf.check('kuma');
  const row=shelf.get(recipe('kuma'));
  assert.equal(row.digest,payload.digest);
  assert.doesNotMatch(row.warning,/secret/);
});
test('商店：HTTP 鉴权、只读、无服务时拒绝执行',async t=>{
  const p=await startPanel();
  t.after(()=>p.close());
  assert.equal((await p.request('/api/shop',{auth:false})).status,401);
  const list=(await p.request('/api/shop')).data;
  assert.equal(list.ready,false);assert.equal(list.apps.length,RECIPES.length);
  assert.equal((await p.issueConfirm('shop.install',payload)).status,403);
  const q=await startPanel({env:{PANEL_ENABLE_WRITES:'1'}});
  t.after(()=>q.close());
  assert.equal((await q.confirmAnd('/api/shop/action','shop.install',payload,{method:'POST',body:{op:'install',payload}})).response.status,403);
});
test('商店：HTTP → 本地 IPC → 模拟 Docker，绑定参数、防重放、启停及审计',async t=>{
  const sock=process.platform==='win32'?'\\\\.\\pipe\\lite-'+randomUUID():join(os.tmpdir(),'lp-'+randomUUID()+'.sock');
  const {engine}=fake();
  const worker=workerServer(engine).listen(sock);
  await once(worker,'listening');t.after(()=>worker.close());
  const p=await startPanel({platform:'linux',env:{PANEL_ENABLE_WRITES:'1',PANEL_SHOP_SOCKET:SHOP_SOCKET},shopTransport:q=>callShop(q,sock)});
  t.after(()=>p.close());
  const action=(op,body,confirm)=>p.request('/api/shop/action',{method:'POST',body:{op,payload:body},confirm});
  assert.equal((await p.request('/api/shop')).data.ready,true);
  const first=(await p.issueConfirm('shop.install',payload)).data.token;
  assert.equal((await action('install',{...payload,port:18100},first)).status,403);
  const valid=(await p.issueConfirm('shop.install',payload)).data.token;
  assert.equal((await action('install',payload,valid)).status,200);
  assert.equal((await action('install',payload,valid)).status,403);
  for(const op of ['stop','start']){
    const body={id:'kuma',container:cid};
    const res=await action(op,body,(await p.issueConfirm('shop.'+op,body)).data.token);
    assert.equal(res.status,200);
    assert.equal((await p.request('/api/shop')).data.containers.kuma.state,op==='stop'?'exited':'running');
  }
  assert.match(JSON.stringify((await p.request('/api/audit')).data),/shop\.install/);
});

test('商店服务检查只读取已运行应用的本机端口，不跟随跳转',async()=>{
  const {appHealth}=await import('../src/shop.mjs');
  const row={state:'running',port:18309};
  const shop={read:async()=>({ready:true,containers:{nginx:row}})};
  let observed;
  const get=async (url,opts)=>{observed=[url,opts.redirect];return new Response('',{status:302,headers:{location:'https://example.com/'}})};
  assert.equal((await appHealth(shop,'nginx',{get})).reachable,true);
  assert.deepEqual(observed,['http://127.0.0.1:18309/','manual']);
  assert.equal((await appHealth(shop,'nginx',{get:async()=>new Response('',{status:503})})).reachable,false);
  row.port=22;await assert.rejects(appHealth(shop,'nginx',{get}),/异常/);
  row.port=18309;row.state='exited';await assert.rejects(appHealth(shop,'nginx',{get}),/未运行/);
  await assert.rejects(appHealth(shop,'missing',{get}),/清单/);
});
test('应用检测接口要求登录，拒绝请求提供的外部目标',async t=>{
  const p=await startPanel();t.after(()=>p.close());
  const url='/api/shop/health?id=nginx&port=22';
  assert.equal((await p.request(url,{auth:false})).status,401);
  assert.equal((await p.request(url)).status,409);
});
