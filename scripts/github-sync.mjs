#!/usr/bin/env node
// Upload a reviewed source snapshot without relying on a local git checkout.
import {readFileSync, readdirSync, lstatSync, writeFileSync, realpathSync} from 'node:fs';
import {execFileSync,spawnSync} from 'node:child_process';
import {createHash,sign,verify} from 'node:crypto';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

const root=path.resolve(import.meta.dirname,'..');
const owner='yunshancangcang', name='LitePanel', repo=owner+'/'+name;
const apiRoot='repos/'+repo;
const version=JSON.parse(readFileSync(path.join(root,'package.json'))).version;
const top=['package.json','index.html','app.js','styles.css','server.mjs','README.md','CHANGELOG.md'];
const hash=b=>createHash('sha256').update(b).digest('hex');

export function filesForSync(base=root){
  const files={};
  function take(rel){
    const loc=path.join(base,rel);
    const stat=lstatSync(loc);
    if(!stat.isFile() || stat.isSymbolicLink() || stat.size>1024*1024)throw Error('文件类型或大小异常 '+rel);
    const buf=readFileSync(loc),content=buf.toString('utf8');
    if(!Buffer.from(content).equals(buf)||content.includes('\0')||/-----BEGIN [A-Z ]*PRIVATE KEY-----[\r\n]+[a-z0-9+/=]{32}|\bgh[pousr]_[0-9a-z]{26,}|github_pat_[a-z0-9_]{32,}/i.test(content))throw Error('疑似密钥或非文本内容，未上传 '+rel);
    files[rel]=content;
  }
  for(const file of [...top,'install.sh','.gitignore','.gitattributes','GitHub-Sync.cmd'])take(file);
  for(const folder of ['scripts','src','test','updates']){
    const dir=path.join(base,folder);
    if(lstatSync(dir).isSymbolicLink())throw Error('拒绝目录链接 '+folder);
    for(const file of readdirSync(dir).sort()){
      const allowed=folder==='updates'?['release-public.pem','current.json'].includes(file):
        /^[a-z0-9][a-z0-9.-]*\.(?:mjs|service|example|sh)$/i.test(file);
      if(allowed)take(folder+'/'+file);
    }
  }
  return files;
}
export function prepareChannel(files,keyfile) {
  const pub=files['updates/release-public.pem'];
  const release=Object.entries(files).filter(([p])=>top.includes(p)||p.startsWith('scripts/')||p.startsWith('src/'));
  let doc;
  if(keyfile){
    const keyPath=realpathSync(keyfile);
    if(!path.relative(root,keyPath).startsWith('..') && !path.isAbsolute(path.relative(root,keyPath)))throw Error('签名私钥必须在项目外');
    const manifest=JSON.stringify({format:1,name:'litepanel',version,files:release.map(([p,v])=>({path:p,size:Buffer.byteLength(v),sha256:hash(v)}))},null,2)+'\n';
    doc={manifest,signature:sign(null,Buffer.from(manifest),readFileSync(keyPath)).toString('base64')};
  }else if(files['updates/current.json'])doc=JSON.parse(files['updates/current.json']);
  if(!doc || !verify(null,Buffer.from(doc.manifest),pub,Buffer.from(doc.signature,'base64')))throw Error('发布清单未签名或签名与公钥不匹配');
  const obj=JSON.parse(doc.manifest);
  const current=obj.version===version && obj.files.length===release.length && obj.files.every(x=>files[x.path] && x.sha256===hash(files[x.path]));
  if(!current) {
    // Leave the last signed update untouched. Source changes alone never authorize a VPS update.
    delete files['updates/current.json'];
    return false;
  }
  if(keyfile) files['updates/current.json']=JSON.stringify(doc,null,2)+'\n';
  return true;
}
function gh(endpoint,data,method='POST'){
  const args=['api','--hostname','github.com',endpoint];
  if(data)args.push('--method',method,'--input','-');
  try{
    return JSON.parse(execFileSync('gh',args,{input:data?JSON.stringify(data):undefined,stdio:['pipe','pipe','pipe'],maxBuffer:8*1024*1024,timeout:90000,encoding:'utf8'}));
  }catch(e){
    const status=String(e.stderr||'').match(/HTTP (\d+)/)?.[1];
    const error=Error(e.code==='ENOENT'?'请先安装 GitHub CLI。':'GitHub 请求未完成 '+endpoint+' '+(status||'请检查 gh 登录与网络'));
    error.status=status;throw error;
  }
}
export async function sync(files,request=gh){
  if((await request('user')).login!==owner)throw Error('GitHub 登录账号必须为 '+owner);
  let remote;
  try{remote=await request(apiRoot);}catch(e){
    if(e.status!=='404')throw e;
    remote=await request('user/repos',{name,private:true,auto_init:true,description:'轻量 VPS 管理面板 · 应用商店、容器、监控与备份'});
  }
  if(remote.full_name!==repo || typeof remote.private!=='boolean' || remote.archived || !remote.default_branch)throw Error('仅允许写入指定的 LitePanel 仓库');
  const branch=remote.default_branch;
  if(!/^[A-Za-z0-9_.-]+$/.test(branch))throw Error('默认分支格式异常');
  const base=apiRoot+'/git/';
  let parent;
  for(let i=0;i<4;i++){
    try {parent=(await request(base+'ref/heads/'+branch)).object.sha;break;}
    catch(e){if(!['404','409'].includes(e.status)||i===3)throw e;await new Promise(done=>setTimeout(done,1500));}
  }
  const previous=(await request(base+'commits/'+parent)).tree.sha;
  const snapshot=await request(base+'trees/'+previous+'?recursive=1');
  if(snapshot.truncated)throw Error('远端目录过大，请人工核对');
  const remoteFiles=snapshot.tree.filter(f=>f.type==='blob');
  if(!remoteFiles.some(f=>f.path==='src/app.mjs')&&remoteFiles.some(f=>!['README.md','.gitignore','LICENSE'].includes(f.path)))throw Error('发现同名非 LitePanel 仓库，未写入');
  const known=new Map(remoteFiles.map(f=>[f.path,f.sha]));
  const entries=Object.entries(files).filter(([p,content])=>known.get(p)!==createHash('sha1').update('blob '+Buffer.byteLength(content)+'\0').update(content).digest('hex'))
    .map(([p,content])=>({path:p,type:'blob',mode:p.endsWith('.sh')?'100755':'100644',content}));
  if(!entries.length)return parent;
  const tree=(await request(base+'trees',{base_tree:previous,tree:entries})).sha;
  if(tree===previous)return parent;
  const next=(await request(base+'commits',{message:'Update LitePanel '+version,tree,parents:[parent]})).sha;
  await request(base+'refs/heads/'+branch,{sha:next,force:false},'PATCH');
  if((await request(base+'ref/heads/'+branch)).object.sha!==next)throw Error('远端提交已变化，请核对');
  return next;
}
async function main(){
  const options=process.argv.slice(2);
  if(options.some(x=>!['--check','--prepare'].includes(x)))throw Error('用法：node scripts/github-sync.mjs [--check|--prepare]');
  const files=filesForSync();
  const result=spawnSync(process.execPath,['--test','test/'],{cwd:root,stdio:'inherit',env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot,TEMP:process.env.TEMP,TMP:process.env.TMP,HOME:process.env.HOME,USERPROFILE:process.env.USERPROFILE}});
  if(result.status!==0)throw Error('测试未通过，未上传');
  const signed=prepareChannel(files,process.env.PANEL_SIGNING_KEY);
  console.log('上传清单共 '+Object.keys(files).length+' 个文件。'+(signed?'签名版本已验证。':'仅同步源码，保留远端原签名版本。'));
  if(options.includes('--prepare') && signed)writeFileSync(path.join(root,'updates/current.json'),files['updates/current.json']);
  if(options.length)return;
  try{gh('user');}catch(e){
    if(!process.stdin.isTTY || !process.stdout.isTTY)throw e;
    if(spawnSync('gh',['auth','login','--hostname','github.com','--web'],{stdio:'inherit'}).status!==0)throw e;
  }
  const sha=await sync(files);
  console.log('已核实 https://github.com/'+repo+'/commit/'+sha);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.message);process.exitCode=1;});
