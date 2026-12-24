#!/usr/bin/env node
// Runs as a separate Linux user. Never run this worker as root or as the web service account.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import net from 'node:net';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import { mkdtemp,rm,writeFile,chmod, lstat, unlink } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { PanelError } from '../src/errors.mjs';
import { createShopEngine, SHOP_SOCKET } from '../src/shop.mjs';

const execute = promisify(execFile);
export function localDocker(uid) {
  const endpoint='/run/user/'+uid+'/docker.sock';
  return async function docker(args,timeout=8000) {
    try {
      const s=await lstat(endpoint);
      if(!s.isSocket() || s.uid!==uid) throw new Error('socket');
      const {stdout}=await execute(process.env.LITEPANEL_DOCKER === 'managed' ? '/opt/litepanel-runtime/docker-29.10.2/docker' : '/usr/bin/docker',['--host','unix://'+endpoint,...args],{
        shell:false,timeout,maxBuffer:512*1024,env:{PATH:'/usr/bin:/bin',LANG:'C',HOME:process.env.HOME || '/nonexistent'}
      });
      return stdout;
    }catch(e){
      if(e.killed) throw new PanelError(504,'Docker 操作超时，请刷新容器状态');
      if(args[0]==='image') throw new PanelError(502,'无法拉取指定镜像，请检查镜像仓库网络与磁盘空间');
      if(args[0]==='info') throw new PanelError(503,'请检查独立用户的 Rootless Docker 与客户端');
      throw new PanelError(502,'Docker 执行失败，请检查容器状态、端口或可用磁盘');
    }
  };
}
// Only fixed container destinations. No secret is passed on a process command line.
export function containerFile(docker) {
  return async (id,app,content)=>{
    const dest={nginx:'/usr/share/nginx/html/index.html',redis:'/litepanel-redis.conf',postgres:'/litepanel-password'}[app];
    if(!['nginx','redis','postgres'].includes(app)||!/^[a-f0-9]{64}$/.test(id))throw new PanelError(400,'无效容器目标');
    const data=app==='redis'?'appendonly yes\nrequirepass '+content+'\n':content;
    const dir=await mkdtemp(join(tmpdir(),'litepanel-shop-'));
    try{
      const file=join(dir,'content');
      await writeFile(file,data,{flag:'wx',mode:0o600});
      // The containing temporary directory is 0700. Service processes inside the container need read access.
      await chmod(file,0o644);
      await docker(['container','cp',file,id+':'+dest],30000);
    }finally{await rm(dir,{recursive:true,force:true});}
  };
}
export function workerServer(handle) {
  const server=net.createServer(sock=>{
    let raw='',received=false;
    sock.setEncoding('utf8');
    sock.setTimeout(5000,()=>sock.destroy());
    sock.on('error',()=>sock.destroy());
    sock.on('data',async part=>{
      if(received || raw.length+part.length>210000) return sock.destroy();
      raw+=part;
      if(!raw.includes('\n'))return;
      received=true;
      sock.setTimeout(510000);
      try {
        const request=JSON.parse(raw);
        if(!['list','check','install','start','stop','remove','publish'].includes(request?.op))throw new PanelError(400,'未知操作');
        sock.end(JSON.stringify(await handle(request)));
      } catch(e) {
        sock.end(JSON.stringify(e instanceof PanelError ? {error:e.message,status:e.status}:{error:'商店请求失败',status:500}));
      }
    });
  });
  server.maxConnections=24;
  return server;
}
async function start() {
  const uid=process.getuid?.();
  if(process.platform!=='linux' || !uid) throw new Error('商店服务要求独立的非 root Linux 用户');
  const dir=await lstat('/run/litepanel-shop');
  if(!dir.isDirectory() || dir.uid!==uid || (dir.mode&0o027)) throw new Error('商店运行时目录必须由服务用户拥有，权限 0750');
  const prev=await lstat(SHOP_SOCKET).catch(e=>{if(e.code!=='ENOENT')throw e;});
  if(prev){
    if(!prev.isSocket() || prev.uid!==uid)throw new Error('套接字路径冲突');
    await unlink(SHOP_SOCKET);
  }
  process.umask(0o117);
  const docker=localDocker(uid);
  const server=workerServer(createShopEngine({docker,copy:containerFile(docker)}));
  server.listen(SHOP_SOCKET,async()=>{await chmod(SHOP_SOCKET,0o660);});
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) await start();
