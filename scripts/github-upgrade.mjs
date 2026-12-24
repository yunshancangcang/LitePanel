#!/usr/bin/env node
// Get the commit which last changed the signed channel, not an arbitrary tip of main.
import {readFileSync,writeFileSync,mkdtempSync,mkdirSync,rmSync,lstatSync} from 'node:fs';
import {createHash,verify} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {pathToFileURL} from 'node:url';
import path from 'node:path';

const repo='yunshancangcang/LitePanel';
const keyFile='/etc/litepanel/release-public.pem';
const home='/opt/litepanel';
const verRE=/^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-rc\.(\d{1,6}))?$/;
function digest(raw){return createHash('sha256').update(raw).digest('hex');}
export function compare(a,b){
  function parse(v){
    const m=verRE.exec(v);
    if(!m)throw Error('版本格式错误');
    return m.slice(1).map(x=>x===undefined?Infinity:Number(x));
  }
  const left=parse(a),right=parse(b);
  for(let i=0;i<4;i++)if(left[i]!==right[i])return left[i]>right[i]?1:-1;
  return 0;
}
function trusted(file,secret){
  const info=lstatSync(file);
  if(info.uid!==0 || !info.isFile() || (info.mode & (secret?0o077:0o022)))throw Error('请检查 root 文件归属与权限 '+file);
  return readFileSync(file,'utf8').trim();
}
export function releaseInfo(doc,key,rc){
  if(!verify(null,Buffer.from(doc.manifest),key,Buffer.from(doc.signature,'base64')))throw Error('签名不匹配，停止升级');
  const data=JSON.parse(doc.manifest);
  if(data.name!=='litepanel'||data.format!==1||!verRE.test(data.version)||!Array.isArray(data.files)||data.files.length>500)throw Error('发布清单不合法');
  if(data.version.includes('-rc.')&&!rc)throw Error('当前为候选版，如需升级请显式指定 --rc');
  const seen=new Set();
  for(const f of data.files){
    if(!/^(?:(?:src|scripts)\/)?[a-zA-Z0-9][a-zA-Z0-9.-]{0,127}$/.test(f.path)||!Number.isSafeInteger(f.size)||f.size<0||f.size>1048576||!(/^[0-9a-f]{64}$/.test(f.sha256))||seen.has(f.path))throw Error('非法发布文件');
    seen.add(f.path);
  }
  if(!seen.has('server.mjs')||!seen.has('package.json')||!seen.has('src/app.mjs'))throw Error('发布清单不完整');
  return data;
}
export async function download(read,key,allowRC,local,temp,source=home){
  const commits=await read('commits?path=updates%2Fcurrent.json&per_page=1');
  const sha=commits?.[0]?.sha;
  if(!/^[a-f0-9]{40}$/.test(sha||''))throw Error('未找到签名版本');
  const at=rel=>'contents/'+rel+'?ref='+sha;
  const doc=JSON.parse((await read(at('updates/current.json'),true)).toString('utf8'));
  const manifest=releaseInfo(doc,key,allowRC);
  if(compare(manifest.version,local)<=0)return null;
  const folder=path.join(temp,'release');
  mkdirSync(folder,{mode:0o755});
  for(const sub of ['scripts','src'])mkdirSync(path.join(folder,sub),{mode:0o755});
  for(const f of manifest.files){
    let raw;
    try{const old=readFileSync(path.join(source,f.path));if(digest(old)===f.sha256)raw=old;}catch{}
    if(!raw)raw=await read(at(f.path),true);
    if(raw.length!==f.size||digest(raw)!==f.sha256)throw Error('发布文件校验失败 '+f.path);
    writeFileSync(path.join(folder,f.path),raw,{flag:'wx',mode:f.path.startsWith('scripts/')?0o755:0o644});
  }
  writeFileSync(path.join(folder,'release.json'),doc.manifest,{flag:'wx',mode:0o644});
  const signature=path.join(temp,'release.sig');
  writeFileSync(signature,Buffer.from(doc.signature,'base64'),{mode:0o600});
  return {version:manifest.version,folder,signature,sha};
}
async function main(){
  if(process.platform!=='linux'||process.getuid()!==0)throw Error('请在已安装 LitePanel 的 Linux 上通过 sudo 运行');
  const args=process.argv.slice(2);
  if(args.some(x=>!['--rc','--check'].includes(x)))throw Error('可用参数 --rc 和 --check');
  const key=trusted(keyFile,false),token=trusted('/etc/litepanel/github.token',true);
  if(!token||/\s/.test(token))throw Error('GitHub 只读令牌格式错误');
  const local=JSON.parse(readFileSync(home+'/package.json')).version;
  const temp=mkdtempSync('/var/tmp/litepanel-gh-');
  try{
    async function read(rel,raw=false){
      const r=await fetch('https://api.github.com/repos/'+repo+'/'+rel,{redirect:'error',signal:AbortSignal.timeout(30000),headers:{
        authorization:'Bearer '+token,accept:raw?'application/vnd.github.raw+json':'application/vnd.github+json','user-agent':'LitePanel-upgrade'}});
      if(!r.ok)throw Error('GitHub HTTP '+r.status+'，请检查网络、仓库权限和签名版本');
      const chunks=[];let length=0;
      for await (const chunk of r.body){length+=chunk.length;if(length>2097152)throw Error('响应过大');chunks.push(chunk);}
      const buf=Buffer.concat(chunks);
      return raw?buf:JSON.parse(buf);
    }
    const update=await download(read,key,args.includes('--rc'),local,temp);
    if(!update){console.log('没有更高的已签名版本，系统未改动。');return;}
    console.log(local+' → '+update.version+'  已通过签名与逐文件验证 '+update.sha);
    if(args.includes('--check'))return;
    execFileSync('/bin/bash',[home+'/scripts/upgrade.sh','--package',update.folder,'--signature',update.signature,'--pubkey',keyFile,'--version',update.version,'--node',process.execPath],{stdio:'inherit'});
    if (lstatSync('/etc/systemd/system/litepanel-shop.service',{throwIfNoEntry:false}))
      execFileSync('/usr/bin/systemctl',['try-restart','litepanel-shop.service'],{stdio:'ignore'}); 
  }finally{rmSync(temp,{recursive:true,force:true});}
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href)main().catch(e=>{console.error(e.message);process.exitCode=1;});
