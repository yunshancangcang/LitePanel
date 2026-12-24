import {readFile, stat, access, writeFile} from 'node:fs/promises';
import {constants} from 'node:fs';
import {PanelError} from './errors.mjs';

const base='/run/litepanel-setup/';
export function environment({enabled, platform, now=Date.now, arch=process.arch, fs={readFile,stat,access,writeFile}}) {
  let last=-Infinity, pending=false;
  async function read(){
    const info=platform==='linux' ? await fs.readFile('/etc/os-release','utf8').catch(()=>'') : '';
    const get=k=>info.match(new RegExp('^'+k+'=["\']?([^"\'\\n]+)','m'))?.[1]||'';
    const compatible=get('ID')==='debian' && get('VERSION_ID')==='13' && ['x64','arm64'].includes(arch);
    const available=enabled && compatible && await fs.access(base+'request',constants.W_OK).then(()=>true,()=>false);
    const result={node:process.versions.node,os:get('PRETTY_NAME')||platform,arch,enabled,available,compatible,status:'idle',detail:''};
    if(available){
      const [progress,m]=await Promise.all([fs.readFile(base+'progress','utf8').catch(()=>''),fs.stat(base+'progress').catch(()=>null)]);
      const match=/^(running|failed|done):([^\r\n]{1,120})$/.exec(progress.trim());
      if(match){
        result.status=match[1];result.detail=match[2];
        if(result.status==='running' && now()-m?.mtimeMs>1250000)result.status='failed';
      }
      if(now()-last<4500 && (m?.mtimeMs??0)<last){
        result.status='running';result.detail='正在提交系统任务';
      }
    }
    return result;
  }
  async function start(){
    if(pending || now()-last<15000) throw new PanelError(409,'安装任务已提交，请稍后刷新');
    pending=true;
    try {
      const info=await read();
      if(!info.available)throw new PanelError(403,'环境安装未启用或系统不支持');
      if(info.status==='running')throw new PanelError(409,'正在准备运行环境');
      try {await fs.writeFile(base+'request','1',{flag:'w'});}
      catch {throw new PanelError(503,'提交失败，请检查 litepanel-setup.path');}
      last=now();
      return {ok:true,message:'已提交 Docker 安装任务'};
    } finally {pending=false;}
  }
  return {read,start};
}
