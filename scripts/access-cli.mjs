#!/usr/bin/env node
import {execFileSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {readFileSync,writeFileSync,renameSync,unlinkSync,chownSync,chmodSync,existsSync,statSync} from 'node:fs';
import {isIP,createServer} from 'node:net';
import {get} from 'node:https';
import {checkServerIdentity,createSecureContext} from 'node:tls';
import {isAbsolute} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {adminName,validPort,tunnel,publicHost,checkCert} from '../src/access.mjs';
import {hashPassword,passwordRecordToString} from '../src/auth.mjs';

const base='/etc/litepanel/', envFile=base+'litepanel.env', chain=base+'https-chain.pem', key=base+'https-key.pem';
const [op,a,b,c,d,lineage]=process.argv.slice(2);
const random=()=>randomBytes(24).toString('hex');
const version=JSON.parse(readFileSync(new URL('../package.json',import.meta.url))).version;
function settings(s){
  const values={};
  for(const line of s.split('\n')){
    const pair=line.match(/^\s*(PANEL_\w+)\s*=\s*(.*)$/);
    if(pair)values[pair[1]]=pair[2].trim().replace(/^(['"])(.*)\1$/,'$2');
  }
  return values;
}
function update(text,patch){
  const lines=text.split('\n').filter(line=>!Object.hasOwn(patch,line.match(/^\s*(PANEL_\w+)\s*=/)?.[1]));
  for(const [k,v] of Object.entries(patch)){
    if(v===null)continue;
    if(!/^[a-zA-Z0-9./_$-]+$/.test(String(v)))throw Error('配置字段无效 '+k);
    lines.push(k+'='+v);
  }
  return lines.join('\n').trimEnd()+'\n';
}
function file(path,data){
  if(data===null){if(existsSync(path))unlinkSync(path);return;}
  const tmp=base+'.lp-'+random();
  try{
    writeFileSync(tmp,data,{mode:0o600,flag:'wx'});
    chownSync(tmp,0,statSync(base).gid);
    chmodSync(tmp,0o640);
    renameSync(tmp,path);
  }finally{if(existsSync(tmp))unlinkSync(tmp);}
}
function portOf(cfg){return validPort(Number(cfg.PANEL_PORT||8765));}
function info(cfg,local=op==='info'?a:undefined){
  const port=portOf(cfg);
  console.log('\nLitePanel '+version+'   ·   访问指南');
  try{
    const t=tunnel({connection:process.env.SSH_CONNECTION,user:process.env.SUDO_USER||'root',port,localPort:local===undefined?port:Number(local)});
    console.log('① 在电脑的 PowerShell 或终端运行，并保持该窗口打开\n'+t.command+'\n② 本机浏览器打开 '+t.url);
    console.log('若使用 NAT 或跳板机，请换成实际的 SSH 地址和端口。');
  }catch{
    if(local!==undefined)validPort(Number(local));
    console.log('本机使用 SSH 隧道，将 127.0.0.1:'+(local||port)+' 转发到服务器 127.0.0.1:'+port+'。\n浏览器打开 http://127.0.0.1:'+(local||port)+'/');
  }
  console.log('Xshell 本地转发 · 源端口 '+(local||port)+' → 目标 127.0.0.1:'+port);
  console.log(cfg.PANEL_AUTH_MODE==='password'?'③ 使用面板账号 '+(cfg.PANEL_ADMIN_USER||'admin')+' 和密码登录':'③ 在 VPS 终端读取访问令牌，默认命令为 cat /var/lib/litepanel/token');
  console.log(cfg.PANEL_TLS_HOST?'公网 HTTPS 已配置，执行 litepanel url 查看私密入口。':'公网 HTTPS 未启用。');
  console.log('管理菜单 · litepanel    设置密码 · litepanel passwd    服务检查 · litepanel check');
}
function url(cfg){
  if(!cfg.PANEL_TLS_HOST)throw Error('未启用 HTTPS。可先执行 litepanel passwd，然后执行 litepanel https 域名');
  console.log('仅本人保存此入口，切勿公开或截图分享。\nhttps://'+cfg.PANEL_TLS_HOST+':'+cfg.PANEL_TLS_PORT+'/'+cfg.PANEL_TLS_ENTRY);
}
async function healthy(cfg){
  const r=await fetch('http://127.0.0.1:'+portOf(cfg)+'/healthz',{redirect:'error',signal:AbortSignal.timeout(2000)});
  const data=await r.json();
  if(!r.ok||!data.ready||data.version!==version)throw Error('面板版本或健康检查不匹配');
}
function verifyTLS(cfg){
  const host=cfg.PANEL_TLS_HOST,port=Number(cfg.PANEL_TLS_PORT);
  return new Promise((resolve,reject)=>{
    get({hostname:'127.0.0.1',port,servername:isIP(host)?'':host,headers:{Host:host+':'+port},agent:false,
      path:'/'+cfg.PANEL_TLS_ENTRY,signal:AbortSignal.timeout(3500),
      checkServerIdentity:(_,cert)=>checkServerIdentity(host,cert)},r=>{
      r.resume();
      if(r.statusCode===303&&r.headers.location==='/')resolve();
      else reject(Error('安全入口探测失败'));
    }).on('error',reject);
  });
}
function restart(){
  execFileSync('systemctl',['restart','litepanel.service'],{timeout:30000});
}
async function free(port){
  await new Promise((resolve,reject)=>{
    const s=createServer(socket=>socket.destroy());
    s.once('error',()=>reject(Error('端口 '+port+' 正在使用或不可绑定')));
    s.listen(port,'127.0.0.1',()=>s.close(resolve));
  });
}
async function change(text,patch,certFiles=[],probe=true){
  const next=update(text,patch),cfg=settings(next);
  const changes=[...certFiles,[envFile,next]];
  const originals=changes.map(([p])=>[p,existsSync(p)?readFileSync(p):null]);
  try{
    for(const item of changes)file(...item);
    restart();
    let last;
    for(let i=0;i<24;i++){
      try{await healthy(cfg);last=null;break;}catch(e){last=e;}
      await delay(450);
    }
    if(last)throw last;
    if(probe&&cfg.PANEL_TLS_HOST)await verifyTLS(cfg);
    return cfg;
  }catch(e){
    for(const item of originals)file(...item);
    restart();
    throw Error('变更未通过自检，已恢复原配置并请求重启。'+e.message);
  }
}
async function run(){
  if(process.getuid?.()!==0)throw Error('需要 root 管理员。');
  const text=readFileSync(envFile,'utf8'),cfg=settings(text);
  if(op==='info')return info(cfg);
  if(op==='forward'){
    const port=Number(a);
    if(!Number.isInteger(port)||port<18000||port>18999)throw Error('应用端口应为 18000 至 18999');
    const t=tunnel({connection:process.env.SSH_CONNECTION,user:process.env.SUDO_USER||'root',port});
    console.log('在本机终端运行\n'+t.command+'\n本机连接地址 127.0.0.1:'+port+' · Web 应用可打开 '+t.url);
    return;
  }
  if(op==='url')return url(cfg);
  if(op==='check'){
    for(const unit of ['litepanel.service','litepanel-setup.path','litepanel-shop.service']){
      let status='未启用';
      try{status=execFileSync('systemctl',['is-active',unit],{encoding:'utf8'}).trim();}
      catch(e){status=e.stdout?.toString().trim()||status;}
      console.log(unit+' · '+status);
    }
    await healthy(cfg);
    console.log('本机 HTTP 正常 · '+version+' · '+portOf(cfg));
    if(cfg.PANEL_TLS_HOST){
      await verifyTLS(cfg);
      console.log('本机 TLS 验证通过，证书到期 '+checkCert(cfg.PANEL_TLS_HOST,readFileSync(chain))+'。外网连通性需另外验证。');
    }
    return;
  }
  if(op==='passwd'){
    const password=readFileSync(0,'utf8');
    if(password.length<12||password.length>1024||!password.trim())throw Error('密码长度要求 12 至 1024 个字符');
    const next=await change(text,{PANEL_ADMIN_USER:adminName(a),PANEL_AUTH_MODE:'password',PANEL_PASSWORD_FILE:null,
      PANEL_PASSWORD_HASH:passwordRecordToString(await hashPassword(password))},[],false);
    console.log('面板账号已更新，旧会话失效。本机 API 仍兼容原令牌。');return info(next);
  }
  if(op==='port'){
    const port=validPort(Number(a),1024);
    if(port===Number(cfg.PANEL_TLS_PORT))throw Error('不能与 HTTPS 端口相同');
    if(port!==portOf(cfg))await free(port);
    const next=await change(text,{PANEL_PORT:port});return info(next);
  }
  if(op==='local'){
    await change(text,{PANEL_TLS_HOST:null,PANEL_TLS_PORT:null,PANEL_TLS_ENTRY:null,PANEL_TLS_LINEAGE:null});
    console.log('已关闭独立公网入口，保留本地面板和证书文件。');return;
  }
  if(op==='renew' && (!cfg.PANEL_TLS_LINEAGE || cfg.PANEL_TLS_LINEAGE!==process.env.RENEWED_LINEAGE))return;
  if(cfg.PANEL_AUTH_MODE!=='password'||!cfg.PANEL_ADMIN_USER)throw Error('请先执行 litepanel passwd 设置面板账号和密码。');
  if(op==='rotate') {
    if(!cfg.PANEL_TLS_HOST)throw Error('未配置 HTTPS');
    return url(await change(text,{PANEL_TLS_ENTRY:random()}));
  }
  const renew=op==='renew';
  const host=publicHost(renew?cfg.PANEL_TLS_HOST:a),port=validPort(Number(renew?cfg.PANEL_TLS_PORT:b),1024);
  if(port===portOf(cfg))throw Error('公网端口和本机端口应不同');
  if(port!==Number(cfg.PANEL_TLS_PORT))await free(port);
  if(op==='preflight'){
    if(isIP(host)||host!==a)throw Error('证书申请请使用小写域名。IPv4 请使用 tls 子命令和已有证书。');
    return;
  }
  if(!renew&&op!=='tls')throw Error('不支持的操作');
  const folder=renew?cfg.PANEL_TLS_LINEAGE:lineage;
  if(folder&&folder!=='/etc/letsencrypt/live/litepanel-'+host)throw Error('证书目录不匹配');
  const paths=folder?[folder+'/fullchain.pem',folder+'/privkey.pem']:[c,d];
  if(paths.some(p=>!isAbsolute(p)||!statSync(p).isFile()||statSync(p).size>131072))throw Error('请指定有效的 PEM 文件绝对路径');
  const [cert,priv]=paths.map(p=>readFileSync(p));
  checkCert(host,cert);
  createSecureContext({cert,key:priv});
  const next=await change(text,{PANEL_TLS_HOST:host,PANEL_TLS_PORT:port,PANEL_TLS_ENTRY:renew?cfg.PANEL_TLS_ENTRY:random(),PANEL_TLS_LINEAGE:folder||null},[[chain,cert],[key,priv]]);
  if(!renew)url(next);
}
run().catch(e=>{console.error('LitePanel · '+e.message);process.exitCode=1;});
