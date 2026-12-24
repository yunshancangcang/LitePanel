#!/usr/bin/env bash
# LitePanel public GitHub bootstrap. Run with Bash, not sh.
# --check verifies the release without changing any service.
set -euo pipefail
case "${1:-}" in
  ''|--check|--enable-shop) ;;
  *) echo 'Usage: bash install.sh [--check|--enable-shop]' >&2; exit 2 ;;
esac
if [[ "${1:-}" != --check ]]; then
  [[ "$(uname -s)" == Linux && -d /run/systemd/system ]] || { echo '需要 Linux 与 systemd' >&2; exit 1; }
  [[ "$EUID" == 0 ]] || { echo '请在 root 的 Bash 终端运行安装命令。' >&2; exit 1; }
  umask 022
  export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
  unset NODE_OPTIONS NODE_PATH
fi
runtime=/opt/litepanel-runtime/node-v24.24.0
if [[ -x $runtime/bin/node ]]; then export PATH="$runtime/bin:$PATH"; fi
if ! command -v node >/dev/null || ! node -e 'process.exit(parseInt(process.versions.node)>=22?0:1)'; then
  [[ "${1:-}" != --check ]] || { echo '仅检查模式需要 Node.js 22+，不会自动安装依赖。' >&2; exit 1; }
  case "$(uname -m)" in
    x86_64) arch=x64; sum=e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17 ;;
    aarch64) arch=arm64; sum=1d72b6c0f94bed300f455af7a57c373b1b899cf6768c51176b336a200db5de31 ;;
    *) echo '自动安装 Node.js 仅支持 Linux x64 和 ARM64' >&2; exit 1 ;;
  esac
  echo '准备独立 Node.js 24.24.0，保留系统运行时…'
  if ! command -v xz >/dev/null; then
    command -v apt-get >/dev/null || { echo '请安装 xz-utils' >&2; exit 1; }
    apt-get update
    DEBIAN_FRONTEND=noninteractive apt-get --no-remove install -y --no-install-recommends xz-utils
  fi
  install -d -m 0755 /opt/litepanel-runtime
  temp=$(mktemp -d /opt/litepanel-runtime/.stage.XXXXXXXX)
  trap 'rm -rf -- "$temp"' EXIT
  curl -q -fsSL --proto '=https' --retry 3 --max-time 300 "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-$arch.tar.xz" -o "$temp/node.tar.xz"
  echo "$sum  $temp/node.tar.xz" | sha256sum -c -
  mkdir "$temp/node"
  tar -xJf "$temp/node.tar.xz" --no-same-owner -C "$temp/node" --strip-components=1 "node-v24.24.0-linux-$arch/bin/node"
  "$temp/node/bin/node" --version
  chmod 755 "$temp/node" "$temp/node/bin" "$temp/node/bin/node"
  mv -T "$temp/node" "$runtime"
  export PATH="$runtime/bin:$PATH"
fi

node --input-type=module - "$@" <<'LITEPANEL_NODE'
import {execFileSync} from 'node:child_process';
import {createHash,verify} from 'node:crypto';
import {existsSync,readFileSync,mkdtempSync,rmSync,writeFileSync,mkdirSync,chmodSync} from 'node:fs';
import path from 'node:path';
import {tmpdir} from 'node:os';
const key=`-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAVWHvPxobgssmdYzQngu4iiILoTKDZJrU2yFQr25C/ac=
-----END PUBLIC KEY-----
`;
import {gunzipSync} from 'node:zlib';
const dest='/opt/litepanel';
const check=process.argv[2]==='--check';
const clean={PATH:path.dirname(process.execPath)+':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',LANG:'C.UTF-8'};
// Read the GitHub archive in memory. Never extract archive paths, symlinks or permissions.
async function archive(){
  const url='https://codeload.github.com/yunshancangcang/LitePanel/tar.gz/refs/heads/main';
  let bytes;
  for(let attempt=1;attempt<=3;attempt++){
    try{
      const res=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(45000)});
      if(!res.ok)throw Error('GitHub 归档 HTTP '+res.status);
      let total=0;const chunks=[];
      for await(const chunk of res.body){
        if((total+=chunk.length)>8388608)throw Error('归档过大');
        chunks.push(chunk);
      }
      bytes=Buffer.concat(chunks);
      break;
    }catch(e){
      if(attempt===3)throw Error('下载 GitHub 归档失败，请检查 codeload.github.com · '+e.message);
      await new Promise(done=>setTimeout(done,1500*attempt));
    }
  }
  const tar=gunzipSync(bytes,{maxOutputLength:32*1024*1024});
  const entries=new Map(),prefix='LitePanel-main/';
  for(let pos=0;pos+512<=tar.length;){
    const header=tar.subarray(pos,pos+512);
    if(header.every(n=>n===0))break;
    const octal=header.toString('ascii',124,136).replace(/\0.*$/s,'').trim();
    if(!/^[0-7]{1,12}$/.test(octal))throw Error('归档文件头无效');
    const size=parseInt(octal,8);
    const name=header.toString('utf8',0,100).split('\0')[0];
    pos+=512;
    if(pos+size>tar.length)throw Error('归档不完整');
    if((header[156]===48||header[156]===0) && name.startsWith(prefix)){
      const file=name.slice(prefix.length);
      if(entries.has(file))throw Error('归档文件重复');
      entries.set(file,tar.subarray(pos,pos+size));
    }
    pos+=Math.ceil(size/512)*512;
  }
  return file=>{
    if(!entries.has(file))throw Error('缺少文件 '+file);
    return entries.get(file);
  };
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
function guide(){
  const cli=dest+'/scripts/lp.sh';
  if(!existsSync(cli))return;
  const env={...clean,SSH_CONNECTION:process.env.SSH_CONNECTION||'',SUDO_USER:process.env.SUDO_USER||''};
  execFileSync('/bin/bash',[cli,'register'],{stdio:'inherit',env});
}
async function main(){
  const get=await archive();
  const doc=JSON.parse(get('updates/current.json'));
  const sig=Buffer.from(doc.signature,'base64');
  if(!verify(null,Buffer.from(doc.manifest),key,sig))throw Error('发布签名验证失败');
  const data=JSON.parse(doc.manifest);
  parts(data.version);
  if(data.name!=='litepanel'||data.format!==1||!Array.isArray(data.files)||data.files.length>500)throw Error('清单异常');
  console.log('LitePanel '+data.version+' · 签名有效');
  const existing=existsSync(dest);
  if(existing&&!check){
    if(!existsSync(dest+'/scripts/upgrade.sh')||!existsSync(dest+'/package.json'))throw Error('目标目录已有其他内容，停止安装');
    const local=JSON.parse(readFileSync(dest+'/package.json'));
    if(local.name!=='litepanel')throw Error('现有目录不是 LitePanel');
    if(!newer(data.version,local.version)){if(process.argv[2]==='--enable-shop' && local.version===data.version)execFileSync('/bin/bash',[dest+'/scripts/enable-shop.sh'],{env:clean,stdio:'inherit'});console.log('已是相同或更新版本，保留现状。');guide();return;}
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
      const files=group.map(f=>get(f.path));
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
    const opts={stdio:'inherit',env:{...clean,LP_BOOTSTRAP:'1'},cwd:dir};
    if(existing){
      execFileSync('/bin/bash',[dest+'/scripts/upgrade.sh','--package',dir,'--pubkey',stage+'/key.pem','--signature',stage+'/sig','--version',data.version,'--node',process.execPath],opts);
      if(existsSync('/etc/systemd/system/litepanel-shop.service'))execFileSync('systemctl',['try-restart','litepanel-shop.service'],opts);
    }else{
      execFileSync('/bin/bash',[dir+'/scripts/install.sh'],opts);
    }
    if(!existing || process.argv[2]==='--enable-shop' || existsSync('/etc/systemd/system/litepanel.service.d/managed-shop.conf')){
      execFileSync('/bin/bash',[dir+'/scripts/enable-shop.sh'],opts);
    }else console.log('保留现有商店权限。如需启用环境安装，请在一键命令后添加 --enable-shop。');
    const pk='/etc/litepanel/release-public.pem';
    if(!existsSync(pk))writeFileSync(pk,key,{flag:'wx',mode:0o644});
    execFileSync('systemctl',['is-active','--quiet','litepanel.service'],opts);
    const config=readFileSync('/etc/litepanel/litepanel.env','utf8');
    const port=Number(config.match(/^PANEL_PORT=(\d+)$/m)?.[1]||8765);
    let ready=false;
    for(let i=0;i<25;i++){
      try{
        const response=await fetch('http://127.0.0.1:'+port+'/healthz',{redirect:'error',signal:AbortSignal.timeout(2000)});
        const state=await response.json();
        if(response.ok && state.ready && state.version===data.version){
          console.log('LitePanel '+data.version+' 健康检查通过 · http://127.0.0.1:'+port);
          ready=true;break;
        }
      }catch{}
      await new Promise(done=>setTimeout(done,600));
    }
    if(ready){guide();return;}
    throw Error('面板尚未就绪，运行 journalctl -u litepanel -n 50 --no-pager 检查。');
  } finally {rmSync(stage,{recursive:true,force:true});}
}
main().catch(e=>{console.error('LitePanel 安装停止：'+e.message);process.exitCode=1;});
LITEPANEL_NODE
