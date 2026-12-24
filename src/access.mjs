import {isIP} from 'node:net';
import {createHash, X509Certificate, timingSafeEqual} from 'node:crypto';
import {createServer} from 'node:https';
import {parseCookies} from './auth.mjs';

export function validPort(port,min=1){
  if(!Number.isInteger(port)||port<min||port>65535)throw Error('端口应为 '+min+' 至 65535 的整数');
  return port;
}
export function tunnel({connection,user,port,localPort=port}){
  const fields=String(connection).trim().split(/\s+/);
  const [client,remote,host,ssh]=fields;
  if(fields.length!==4 || ![client,host].every(ip=>isIP(ip)&&!ip.includes('%')) ||
    ![remote,ssh].every(n=>/^\d{1,5}$/.test(n)) || typeof user!=='string'||!/^[a-zA-Z_][\w.-]{0,63}$/.test(user))
    throw Error('无法识别 SSH 连接信息');
  [Number(remote),Number(ssh),port,localPort].forEach(n=>validPort(n));
  const addr='127.0.0.1:'+localPort;
  return {command:'ssh -N -L '+addr+':127.0.0.1:'+port+' -p '+ssh+' '+user+'@'+host,url:'http://'+addr+'/'};
}
export function adminName(name){
  if(typeof name!=='string'||!/^[A-Za-z][A-Za-z0-9_.-]{0,31}$/.test(name))throw Error('用户名应以英文字母开头，最多 32 位，可含数字、点、下划线及连字符');
  return name;
}
export function publicHost(host){
  if(typeof host!=='string'||host.length>253)throw Error('必须指定域名或 IPv4 地址');
  if(isIP(host)===4)return host;
  const labels=host.toLowerCase().split('.');
  if(labels.length<2||!labels.every(l=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(l))||!/[a-z]/.test(labels.at(-1)))throw Error('请输入完整域名或 IPv4 地址，不含端口、路径或协议');
  return labels.join('.');
}
export function checkCert(host,cert){
  const x=new X509Certificate(cert);
  if(!(isIP(host)?x.checkIP(host):x.checkHost(host,{subject:'never'})))throw Error('证书 SAN 与访问地址不匹配');
  if(Date.parse(x.validFrom)>Date.now()||Date.parse(x.validTo)<=Date.now())throw Error('证书未生效或已过期');
  return x.validTo;
}
export function entryGate({host,port,entry},handler){
  const authority=publicHost(host)+':'+validPort(port,1024);
  if(!/^[a-f0-9]{48}$/.test(entry))throw Error('安全入口无效');
  const stamp=createHash('sha256').update('litepanel-entry:'+entry).digest('hex');
  return (req,res)=>{
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('Cache-Control','no-store');
    const denied=()=>{res.writeHead(404);res.end();};
    if(req.headers.host?.toLowerCase()!==authority)return denied();
    if(req.method==='GET' && req.url==='/'+entry){
      res.writeHead(303,{'Set-Cookie':'__Host-lp_entry='+stamp+'; Secure; HttpOnly; Path=/; SameSite=Strict; Max-Age=43200',Location:'/'});
      return res.end();
    }
    const cookie=parseCookies(req.headers.cookie)['__Host-lp_entry'];
    if(!/^[a-f0-9]{64}$/.test(cookie)||!timingSafeEqual(Buffer.from(stamp),Buffer.from(cookie)))return denied();
    if(req.headers.authorization || (req.headers.origin!==undefined && req.headers.origin!=='https://'+authority))return denied();
    handler(req,res);
  };
}
export function tlsServer({config,listener},opts){
  if(config.authMode!=='password'||config.port===opts.port)throw Error('HTTPS 需要密码模式和独立端口');
  checkCert(opts.host,opts.cert);
  const server=createServer({cert:opts.cert,key:opts.key,minVersion:'TLSv1.2',headersTimeout:15000,requestTimeout:120000},entryGate(opts,listener));
  server.maxConnections=128;
  return server;
}
