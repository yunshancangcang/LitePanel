import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,access} from 'node:fs/promises';
import {environment} from '../src/environment.mjs';
import {containerFile} from '../scripts/shop-worker.mjs';
import {startPanel} from './helpers.mjs';
import {shopTarget,recipe,RECIPES} from '../src/shop-catalog.mjs';
import {bundled} from '../src/shop-lock.mjs';

function setupOS(id='debian',arch='x64'){
  let time=1_000_000,progress='',stamp=0;
  const calls=[];
  const fs={
    async readFile(p){return p==='/etc/os-release'?'ID='+id+'\nVERSION_ID="13"\nPRETTY_NAME="Debian GNU/Linux 13 (trixie)"\n':progress},
    async stat(){return {mtimeMs:stamp}},
    async access(){},async writeFile(...args){calls.push(args)}
  };
  const setup=environment({enabled:true,platform:'linux',arch,now:()=>time,fs});
  return {setup,calls,tick:n=>{time+=n},set:s=>{progress=s;stamp=time}};
}
test('Debian 13 环境任务只允许写入固定标记，拒绝重复请求并能追踪失败与重试',async()=>{
  const {setup,calls,tick,set}=setupOS();
  assert.equal((await setup.read()).os,'Debian GNU/Linux 13 (trixie)');
  const res=await Promise.allSettled([setup.start(),setup.start()]);
  assert.equal(res.filter(r=>r.status==='fulfilled').length,1);
  assert.deepEqual(calls,[['/run/litepanel-setup/request','1',{flag:'w'}]]);
  assert.equal((await setup.read()).status,'running');
  tick(16000);set('running:下载引擎');
  await assert.rejects(setup.start(),/正在准备/);
  set('failed:下载引擎');
  assert.equal((await setup.read()).detail,'下载引擎');
  await setup.start();assert.equal(calls.length,2);
  tick(1000);set('done:已连接');
  assert.equal((await setup.read()).status,'done');
});
test('不支持的平台和架构不可触发安装',async()=>{
  for(const host of [setupOS('ubuntu'),setupOS('debian','ia32')]){
    await assert.rejects(host.setup.start(),/不支持/);assert.equal(host.calls.length,0);
  }
  assert.equal((await setupOS('debian','arm64').setup.read()).compatible,true);
});
test('独立商店授权不开放系统写入，必须鉴权和确认，不接受额外参数或重放',async t=>{
  const {setup,calls}=setupOS();
  const p=await startPanel({platform:'linux',env:{PANEL_MANAGED_SHOP:'1'},envTransport:setup,shopTransport:async()=>({ready:false,apps:[]})});
  t.after(()=>p.close());
  const path='/api/environment',body={engine:'rootless'};
  assert.equal((await p.request(path,{auth:false})).status,401);
  assert.equal((await p.request(path)).data.available,true);
  assert.equal((await p.issueConfirm('files.mkdir',{path:'abc'})).status,403);
  assert.equal((await p.issueConfirm('environment.install',{...body,command:'ignored'})).status,400);
  assert.equal((await p.request(path,{method:'POST',body})).status,403);
  const confirm=(await p.issueConfirm('environment.install',body)).data.token;
  assert.equal((await p.request(path,{method:'POST',body,confirm})).status,202);
  assert.equal((await p.request(path,{method:'POST',body,confirm})).status,403);
  assert.equal(calls.length,1);
});
test('已有就绪引擎时拒绝重新配置',async t=>{
  const {setup,calls}=setupOS();
  const p=await startPanel({platform:'linux',env:{PANEL_MANAGED_SHOP:'1'},envTransport:setup,shopTransport:async()=>({ready:true,apps:[]})});
  t.after(()=>p.close());
  const body={engine:'rootless'};
  const confirm=(await p.issueConfirm('environment.install',body)).data.token;
  assert.equal((await p.request('/api/environment',{method:'POST',body,confirm})).status,409);
  assert.equal(calls.length,0);
});
test('数据库密码和页面只能写入固定容器位置，检查临时文件清理',async()=>{
  const password='test_value_not_for_use_123';
  const cid='c'.repeat(64);
  for(const [id,path] of [['redis','/litepanel-redis.conf'],['postgres','/litepanel-password'],['nginx','/usr/share/nginx/html/index.html']]){
    let file;
    await containerFile(async args=>{
      assert.equal(args[0],'container');assert.equal(args[1],'cp');
      assert.ok(!args.join(' ').includes(password));
      assert.equal(args[3],cid+':'+path);
      file=args[2];assert.ok((await readFile(file,'utf8')).includes(password));
    })(cid,id,password);
    await assert.rejects(access(file),{code:'ENOENT'});
  }
});
test('商店目录无重复端口，数据库密码不出现在确认摘要，拒绝错误标签',()=>{
  assert.equal(new Set(RECIPES.map(x=>x.port)).size,RECIPES.length);
  assert.deepEqual(Object.keys(bundled).sort(),RECIPES.map(x=>x.id).sort());
  for(const id of ['postgres','redis']){
    const {tag,digest}=bundled[id],{port}=recipe(id);
    const body={id,tag,digest,port,password:'Example_NotReal123!'};
    assert.ok(!shopTarget('shop.install',body).summary.includes(body.password));
    for(const patch of [{password:'short'},{password:body.password+'\n'},{tag:'latest'},{path:'/tmp'}])
      assert.throws(()=>shopTarget('shop.install',{...body,...patch}));
  }
});
test('首页发布限制容器、目标与大小，确认绑定首页内容',async t=>{
  const p=await startPanel({platform:'linux',env:{PANEL_MANAGED_SHOP:'1'},shopTransport:async()=>({ok:true})});
  t.after(()=>p.close());
  const payload={id:'nginx',html:'<h1>Home</h1>',container:'a'.repeat(64)};
  for(const patch of [{id:'redis'},{html:'x'.repeat(32769)},{path:'/tmp'}])
    assert.throws(()=>shopTarget('shop.publish',{...payload,...patch}));
  const confirm=(await p.issueConfirm('shop.publish',payload)).data.token;
  const body={op:'publish',payload:{...payload,html:'replaced'}};
  assert.equal((await p.request('/api/shop/action',{method:'POST',body,confirm})).status,403);
});
