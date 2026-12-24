#!/usr/bin/env bash
# LitePanel private GitHub bootstrap. Run with Bash, not sh.
# --check verifies the release without changing any service.
set -euo pipefail
case "${1:-}" in
  ''|--check) ;;
  *) echo 'Usage: bash install.sh [--check]' >&2; exit 2 ;;
esac
command -v node >/dev/null || { echo '需要系统安装 Node.js 22+' >&2; exit 1; }
node -e 'process.exit(parseInt(process.versions.node)>=22?0:1)' || { echo '需要 Node.js 22+' >&2; exit 1; }
if [[ "${1:-}" != --check ]]; then
  [[ "$(uname -s)" == Linux && -d /run/systemd/system ]] || { echo '需要 Linux 与 systemd' >&2; exit 1; }
  [[ "$EUID" == 0 ]] || { echo '请在 root 的 Bash 终端运行安装命令。' >&2; exit 1; }
fi
if [[ -z "${GH_TOKEN:-}" && ! -r /etc/litepanel/github.token ]] && ! command -v gh >/dev/null; then
  echo '私有仓库需要 gh 登录或本次会话的 GH_TOKEN。' >&2; exit 1
fi

node --input-type=module - "$@" <<'LITEPANEL_NODE'
import {execFileSync} from 'node:child_process';
import {createHash,verify} from 'node:crypto';
import {existsSync,lstatSync,readFileSync,mkdtempSync,rmSync,writeFileSync,mkdirSync,chmodSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
const key=`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAVWHvPxobgssmdYzQngu4iiILoTKDZJrU2yFQr25C/ac=
-----END PUBLIC KEY-----
`;
const base='repos/yunshancangcang/LitePanel/';
const dest='/opt/litepanel', pass='/etc/litepanel/github.token';
const check=process.argv[2]==='--check';
const clean={PATH:'/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C.UTF-8'};
let secret=process.env.GH_TOKEN;
delete process.env.GH_TOKEN;
if(!secret && process.getuid?.()===0 && existsSync(pass)){
  const file=lstatSync(pass);
  if(!file.isFile() || file.uid!==0 || file.mode&0o077) throw Error('github.token 要求 root 所有且权限 0600');
  secret=readFileSync(pass,'utf8').trim();
}
async function read(rel,raw=false){
  const accept=raw?'application/vnd.github.raw+json':'application/vnd.github+json';
  let bytes;
  if(secret){
    const res=await fetch('https://api.github.com/'+base+rel,{headers:{accept,authorization:'Bearer '+secret,'user-agent':'LitePanel-bootstrap'},redirect:'error',signal:AbortSignal.timeout(30000)});
    if(!res.ok)throw Error('GitHub HTTP '+res.status+'，请检查仓库读取权限或 API 限额');
    let total=0; const chunks=[];
    for await(const c of res.body){if((total+=c.length)>2097152)throw Error('响应超限');chunks.push(c);}
    bytes=Buffer.concat(chunks);
  }else{
    bytes=execFileSync('gh',['api','--hostname','github.com','-H','Accept: '+accept,base+rel],{timeout:40000,maxBuffer:2097152,stdio:['ignore','pipe','inherit']});
  }
  return raw?bytes:JSON.parse(bytes);
}
function parts(v){
  const m=/^(\d{1,6})\.(\d{1,6})\.(\d{1,6})(?:-rc\.(\d{1,6}))?$/.exec(v);
  if(!m)throw Error('不支持的版本号');
  return m.slice(1).map(x=>x===undefined?Infinity:Number(x));
}
function newer(a,b){
  const x=parts(a),y=parts(b);
  for(let i=0;i<4;i++)if(x[i]!==y[i])return x[i]>y[i];
  return false;
}
const hash=b=>createHash('sha256').update(b).digest('hex');
async function main(){
  const sha=(await read('commits?path=updates%2Fcurrent.json&per_page=1'))[0]?.sha;
  if(!/^[0-9a-f]{40}$/.test(sha||''))throw Error('找不到签名发布提交');
  const get=p=>read('contents/'+p+'?ref='+sha,true);
  const doc=JSON.parse(await get('updates/current.json'));
  const sig=Buffer.from(doc.signature,'base64');
  if(!verify(null,Buffer.from(doc.manifest),key,sig))throw Error('发布签名验证失败');
  const data=JSON.parse(doc.manifest);
  parts(data.version);
  if(data.name!=='litepanel'||data.format!==1||!Array.isArray(data.files)||data.files.length>500)throw Error('清单异常');
  console.log('LitePanel '+data.version+' · 签名有效 · '+sha);
  const existing=existsSync(dest);
  if(existing&&!check){
    if(!existsSync(dest+'/scripts/upgrade.sh')||!existsSync(dest+'/package.json'))throw Error('目标目录已有其他内容，停止安装');
    const local=JSON.parse(readFileSync(dest+'/package.json'));
    if(local.name!=='litepanel')throw Error('现有目录不是 LitePanel');
    if(!newer(data.version,local.version)){console.log('已是相同或更新版本，保留现状。');return;}
  }
  const stage=mkdtempSync(path.join(check?tmpdir():'/var/tmp','lp-bootstrap-'));
  try{
    const dir=path.join(stage,'pkg');
    for(const sub of ['','src','scripts']){
      const p=path.join(dir,sub);mkdirSync(p);chmodSync(p,0o755);
    }
    for(const f of data.files){
      if(!/^(?:(?:src|scripts)\/)?[A-Za-z0-9][A-Za-z0-9.-]{0,127}$/.test(f.path)||!Number.isInteger(f.size)||f.size<0||f.size>1048576)throw Error('清单路径或大小异常');
    }
    for(let i=0;i<data.files.length;i+=4){
      const group=data.files.slice(i,i+4);
      const files=await Promise.all(group.map(f=>get(f.path)));
      for(const [n,bytes] of files.entries()){
        const f=group[n];
        if(bytes.length!==f.size||hash(bytes)!==f.sha256)throw Error('文件校验失败 '+f.path);
        const loc=path.join(dir,f.path);
        writeFileSync(loc,bytes,{flag:'wx'});chmodSync(loc,f.path.endsWith('.sh')?0o755:0o644);
      }
      console.log('已校验 '+(i+files.length)+' / '+data.files.length);
    }
    if(JSON.parse(readFileSync(dir+'/package.json')).version!==data.version)throw Error('版本不一致');
    writeFileSync(dir+'/release.json',doc.manifest,{flag:'wx'});
    writeFileSync(stage+'/key.pem',key);
    writeFileSync(stage+'/sig',sig);
    if(check){console.log('校验完成，未安装或升级。');return;}
    const opts={stdio:'inherit',env:clean,cwd:dir};
    if(existing){
      execFileSync('/bin/bash',[dest+'/scripts/upgrade.sh','--package',dir,'--pubkey',stage+'/key.pem','--signature',stage+'/sig','--version',data.version,'--node',process.execPath],opts);
      if(existsSync('/etc/systemd/system/litepanel-shop.service'))execFileSync('systemctl',['try-restart','litepanel-shop.service'],opts);
    }else{
      execFileSync('/bin/bash',[dir+'/scripts/install.sh'],opts);
    }
    const pk='/etc/litepanel/release-public.pem';
    if(!existsSync(pk))writeFileSync(pk,key,{flag:'wx',mode:0o644});
    execFileSync('systemctl',['is-active','--quiet','litepanel.service'],opts);
    console.log('LitePanel '+data.version+' 已启动。');
  } finally {rmSync(stage,{recursive:true,force:true});}
}
main().catch(e=>{console.error('LitePanel 安装停止：'+e.message);process.exitCode=1;});
LITEPANEL_NODE
