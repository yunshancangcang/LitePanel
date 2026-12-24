import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {filesForSync,prepareChannel,sync} from '../scripts/github-sync.mjs';
import {download,compare,releaseInfo} from '../scripts/github-upgrade.mjs';
import {startPanel} from './helpers.mjs';

test('就绪探针只显示运行版本，业务接口仍需鉴权',async t=>{
  const p=await startPanel();t.after(()=>p.close());
  const result=await p.request('/healthz',{auth:false});
  assert.deepEqual(result.data,{ready:true,version:JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version});
  assert.equal((await p.request('/api/meta',{auth:false})).status,401);
});
test('GitHub 上传只允许本人指定仓库，拒绝错误仓库及账号',async()=>{
  await assert.rejects(sync({},async()=>({login:'other'})),/账号/);
  await assert.rejects(sync({},async url=>url==='user'?{login:'yunshancangcang'}:{full_name:'yunshancangcang/Other',private:false,default_branch:'main'}),/指定/);
});
test('模拟 GitHub 建仓、带父提交的增量非强制更新和回读',async()=>{
  let head='abc',created=false,changed=0;
  const name='yunshancangcang/LitePanel';
  const result=await sync({'README.md':'readme','app.js':'new'},async (url,body,method)=>{
    if(url==='user')return {login:'yunshancangcang'};
    if(url==='repos/'+name)throw Object.assign(new Error(),{status:'404'});
    if(url==='user/repos'){assert.equal(body.private,true);created=true;return {full_name:name,private:true,default_branch:'main'};}
    if(url.endsWith('/ref/heads/main'))return {object:{sha:head}};
    if(url.endsWith('/commits/abc'))return {tree:{sha:'base'}};
    if(url.includes('recursive=1'))return {tree:[{path:'README.md',type:'blob',sha:createHash('sha1').update('blob 6\0readme').digest('hex')}]};
    if(url.endsWith('/trees')){changed=body.tree.length;assert.equal(body.base_tree,'base');return {sha:'tree'};}
    if(url.endsWith('/commits')){assert.deepEqual(body.parents,['abc']);return {sha:'def'};}
    if(url.endsWith('/refs/heads/main')){assert.equal(body.force,false);assert.equal(method,'PATCH');head=body.sha;return {};}
    throw Error('意外访问');
  });
  assert.equal(created,true);assert.equal(result,'def');assert.equal(changed,1);
});
test('签名升级从固定提交获取，错误签名、版本与文件篡改均阻断',async t=>{
  const base=mkdtempSync(join(tmpdir(),'lp-sign-'));
  t.after(()=>rmSync(base,{recursive:true,force:true}));
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const key=join(base,'sign.pem');
  writeFileSync(key,privateKey.export({type:'pkcs8',format:'pem'}));
  const pub=publicKey.export({type:'spki',format:'pem'});
  const files=filesForSync();
  files['updates/release-public.pem']=pub;
  assert.equal(prepareChannel(files,key),true);
  const doc=JSON.parse(files['updates/current.json']);
  const version=releaseInfo(doc,pub,true).version;
  assert.ok(compare('3.0.0','3.0.0-rc.10')>0);
  assert.ok(compare('3.0.0-rc.11','3.0.0-rc.9')>0);
  if(version.includes('-rc.'))assert.throws(()=>releaseInfo(doc,pub,false),/候选/);
  assert.throws(()=>releaseInfo({...doc,manifest:doc.manifest+' '},pub,true),/签名/);
  const commit='c'.repeat(40);
  async function read(url){
    if(url.startsWith('commits?'))return [{sha:commit}];
    assert.ok(url.endsWith('?ref='+commit));
    return Buffer.from(files[url.slice(9).split('?')[0]]);
  }
  const source=join(base,'missing');
  const ok=await download(read,pub,true,'2.0.0',base,source);
  assert.equal(readFileSync(join(ok.folder,'src/shop.mjs'),'utf8'),files['src/shop.mjs']);
  assert.equal(await download(read,pub,true,version,base,source),null);
  files['app.js']+='danger';
  await assert.rejects(download(read,pub,true,'2.0.0',mkdtempSync(join(base,'bad-')),source),/校验/);
  assert.equal(prepareChannel(files,''),false);
  assert.ok(!files['updates/current.json']);
});
