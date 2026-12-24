import net from 'node:net';
import { PanelError } from './errors.mjs';
import { RECIPES, recipe, shopTarget } from './shop-catalog.mjs';
import { bundled, checked } from './shop-lock.mjs';
import { resolveRelease } from './shop-releases.mjs';

export const SHOP_SOCKET = '/run/litepanel-shop/worker.sock';
const idRE = /^[0-9a-f]{64}$/;
const owner = 'io.litepanel.shop';
const nameFor = app => 'litepanel-' + app.id;

export function createShelf({resolve = resolveRelease, now = Date.now} = {}) {
  const entries = new Map(), pending = new Map();
  function get(app) {
    const entry = entries.get(app.id);
    return { ...app, ...(entry?.data || bundled[app.id]), checked:entry?.checked || checked,
      live:Boolean(entry?.data), warning:entry?.warning || '' };
  }
  function refresh(app) {
    if(app.hub)return;
    if (pending.has(app.id)) return pending.get(app.id);
    const old = entries.get(app.id);
    if (old && now() < old.next) return;
    const task = (async () => {
      try {
        const data = await resolve(app);
        const prev = old?.data || bundled[app.id];
        if (Date.parse(data.published) < Date.parse(prev.published)) throw new Error('上游版本较旧');
        if (data.tag === prev.tag && data.digest !== prev.digest) throw new Error('同版本镜像摘要发生变化，请等待复核');
        entries.set(app.id,{data,checked:new Date(now()).toISOString(),next:now()+3600000});
      } catch (e) {
        const warning = /同版本镜像|上游版本/.test(e.message) ? e.message : '无法核验最新发布，保留上次核验版本';
        entries.set(app.id,{...old,warning,next:now()+60000});
      }
    })().finally(()=>pending.delete(app.id));
    pending.set(app.id,task);
    return task;
  }
  async function check(id) {
    const list = id === 'all' ? RECIPES : [recipe(id)];
    for (let i=0;i<list.length;i+=4) await Promise.all(list.slice(i,i+4).map(refresh));
  }
  return { get, check, list:()=>RECIPES.map(get) };
}

export async function freePort(port) {
  return new Promise((resolve,reject)=>{
    const listener = net.createServer(socket=>socket.destroy());
    listener.once('error',()=>reject(new PanelError(409,'端口已占用或无法绑定，请更换端口')));
    listener.listen(port,'127.0.0.1',()=>listener.close(()=>resolve()));
  });
}

// Only the separate worker owns this engine. Web requests cannot provide flags, paths or commands.
export function createShopEngine({docker, copy, arch = process.arch, shelf=createShelf(), probe=freePort}) {
  let busy = '';
  const machine = arch === 'x64' ? 'amd64' : arch;
  async function list() {
    const info=await docker(['info','--format','{{json .SecurityOptions}}|{{.ServerVersion}}']);
    const [opts,ver] = info.trim().split('|');
    if (!JSON.parse(opts)?.includes('name=rootless') || !(parseInt(ver,10)>=28))
      throw new PanelError(503,'仅支持 Docker 28 及以上的 Rootless 模式');
    if (!['amd64','arm64'].includes(machine)) throw new PanelError(503,'仅支持 Linux AMD64 / ARM64');
    const fmt = '{{.ID}}|{{.Names}}|{{.State}}|{{.Label "io.litepanel.shop.tag"}}|{{.Label "io.litepanel.shop.port"}}|{{.Label "io.litepanel.shop.digest"}}';
    const raw = await docker(['container','ls','-a','--no-trunc','--filter','label='+owner+'=1','--format',fmt]);
    const containers = {};
    for (const line of raw.trim().split('\n')) {
      const [container,name,state,tag,port,digest]=line.split('|');
      const app=RECIPES.find(item=>nameFor(item)===name);
      if(app && idRE.test(container) && /^18\d{3}$/.test(port) && /^sha256:[a-f0-9]{64}$/.test(digest))
        containers[app.id]={container,state,tag,port:Number(port),digest};
    }
    return containers;
  }
  // A named volume/network may be reused only if this worker created it for this app.
  async function ensureResource(kind, name, id) {
    const found=await docker([kind,'ls','--filter','name=^'+name+'$','--format','{{.Name}}']);
    if (found.trim()) {
      const account = await docker([kind,'inspect','--format','{{index .Labels "io.litepanel.shop.owner"}}',name]);
      if (found.trim()===name && account.trim()===id) return;
      throw new PanelError(409,'同名网络或卷不属于该应用，已停止安装');
    }
    await docker([kind,'create','--label',owner+'.owner='+id,name]);
  }
  async function install(app,payload,containers) {
    const selected=shelf.get(app);
    if (payload.tag!==selected.tag || payload.digest!==selected.digest || !selected.arches.includes(machine))
      throw new PanelError(409,'版本、摘要或主机架构不匹配，请刷新商店后重新确认');
    if(containers[app.id]) throw new PanelError(409,'应用已安装，请刷新列表');
    if(Object.values(containers).some(row=>row.port===payload.port)) throw new PanelError(409,'端口已被商店容器预留');
    await probe(payload.port);
    const name=nameFor(app), ref=app.image+'@'+payload.digest;
    const duplicate=await docker(['container','ls','-a','--filter','name=^/'+name+'$','--format','{{.Names}}']);
    if(duplicate.trim()) throw new PanelError(409,'容器名称已存在，未覆盖');
    await docker(['image','pull','--quiet',ref],300000);
    await ensureResource('network',name+'-net',app.id);
    const args=['container','create','--pull=never','--name',name,'--restart','unless-stopped',
      '--network',name+'-net','--security-opt','no-new-privileges=true',
      '--log-driver','local','--log-opt','max-size=10m','--log-opt','max-file=3',
      '--publish','127.0.0.1:'+payload.port+':'+app.target,
      '--label',owner+'=1','--label',owner+'.tag='+payload.tag,'--label',owner+'.port='+payload.port,
      '--label',owner+'.digest='+payload.digest];
    if(app.id==='homepage') args.push('--env',`HOMEPAGE_ALLOWED_HOSTS=localhost:${payload.port},127.0.0.1:${payload.port}`);
    for (const [i,target] of app.mounts.entries()) {
      const volume=name+'-data'+i;
      await ensureResource('volume',volume,app.id);
      args.push('--mount',`type=volume,src=${volume},dst=${target}`);
    }
    if(app.id==='postgres')args.push('--env','POSTGRES_PASSWORD_FILE=/litepanel-password');
    const command=app.id==='redis'?['redis-server','/litepanel-redis.conf']:[];
    const cid=(await docker([...args,ref,...command],30000)).trim();
    if(!idRE.test(cid)) throw new PanelError(502,'创建结果不明确，请刷新检查');
    try {
      if(app.secret)await copy(cid,app.id,payload.password);
      await docker(['container','start',cid],30000);
      const current=(await list())[app.id];
      if(current?.container!==cid || current.state!=='running') throw new PanelError(502,'容器未正常启动');
    } catch (e) {
      // Never force-remove a running container, delete named volumes or touch a pre-existing container.
      try {await docker(['container','rm',cid]);}
      catch {throw new PanelError(502,'启动状态未确认，已保留容器与数据，请刷新检查');}
      throw new PanelError(502,'启动失败，已撤销新容器并保留数据卷。请核对端口与资源。');
    }
    return {ok:true,message:app.name+' 容器已启动，服务初始化可能需要几分钟。'};
  }
  return async ({op,payload={}})=>{
    if(op==='check') {await shelf.check(payload.id);return {apps:shelf.list()};}
    if(op==='list') {
      try {return {apps:shelf.list(),containers:await list(),busy,arch:machine,ready:true};}
      catch(e) {return {apps:shelf.list(),containers:{},ready:false,reason:e instanceof PanelError?e.message:'无法读取 Docker 状态'};}
    }
    shopTarget('shop.'+op,payload);
    const app=recipe(payload.id);
    if(busy) throw new PanelError(409,'商店正在执行其他任务，请稍后重试');
    busy=app.id;
    try{
      const containers=await list();
      if(op==='install') return await install(app,payload,containers);
      if(containers[app.id]?.container!==payload.container) throw new PanelError(409,'目标容器已变更，操作取消');
      if(op==='publish'){
        if(containers.nginx.state!=='running')throw new PanelError(409,'请先启动 Nginx');
        await copy(payload.container,'nginx',payload.html);
        return {ok:true,message:'已更新 Nginx 首页'};
      }
      if(op==='remove'){
        if(!['exited','created','dead'].includes(containers[app.id].state))throw new PanelError(409,'请先停止应用，再移除容器');
        await docker(['container','rm',payload.container],45000);
        return {ok:true,message:app.name+' 已移除，数据卷和网络已保留'};
      }
      await docker(['container',op,payload.container],45000);
      return {ok:true,message:app.name+(op==='start'?' 已启动':' 已停止')};
    } finally {busy='';}
  };
}

export function callShop(request, socketPath=SHOP_SOCKET) {
  return new Promise((resolve,reject)=>{
    const sock=net.createConnection(socketPath);
    let response='';
    const fail=()=>{sock.destroy();reject(new PanelError(503,'无法连接商店服务，请检查 litepanel-shop 服务及套接字权限'));};
    sock.setTimeout(request.op==='list'?20000:request.op==='check'?150000:510000,fail);
    sock.on('error',fail);
    sock.on('connect',()=>sock.write(JSON.stringify(request)+'\n'));
    sock.setEncoding('utf8');
    sock.on('data',chunk=>{response+=chunk;if(response.length>65536)fail();});
    sock.on('end',()=>{
      try{
        const data=JSON.parse(response);
        if(data.error) reject(new PanelError(data.status || 502,data.error));
        else resolve(data);
      }catch{fail();}
    });
  });
}

export function createShop({enabled,writeEnabled,send=callShop,shelf=createShelf()}) {
  return {
    async read(id) {
      if(id!==undefined && id!=='all') recipe(id);
      if(enabled) {
        try {
          if(id!==undefined) await send({op:'check',payload:{id}});
          return {...await send({op:'list'}),writeEnabled,enabled};
        }catch(e) {
          if(id!==undefined) throw e;
          return {apps:shelf.list(),ready:false,writeEnabled,enabled,reason:'商店服务未连接，请检查 litepanel-shop.service'};
        }
      }
      if(id!==undefined) await shelf.check(id);
      return {apps:shelf.list(),ready:false,writeEnabled,enabled,reason:'浏览模式 · 安装需要 Linux 和独立商店服务'};
    },
    async mutate(op,payload) {
      if(!writeEnabled || !enabled) throw new PanelError(403,'商店未启用写操作');
      shopTarget('shop.'+op,payload);
      return send({op,payload});
    }
  };
}

// Only check the port reported by the dedicated worker for an installed recipe.
export async function appHealth(shop,id,{get=fetch,connect=net.createConnection}={}){
  const app=recipe(id);
  const state=await shop.read();
  const row=state.containers?.[id];
  if(!state.ready||!row||row.state!=='running')throw new PanelError(409,'应用尚未运行，请先检查引擎与容器');
  if(!Number.isInteger(row.port)||row.port<18000||row.port>18999)throw new PanelError(409,'容器端口异常');
  if(app.secret){
    const reachable=await new Promise(resolve=>{
      const socket=connect({host:'127.0.0.1',port:row.port});
      const done=value=>{socket.destroy();resolve(value);};
      socket.setTimeout(3000,()=>done(false));
      socket.once('connect',()=>done(true));
      socket.once('error',()=>done(false));
    });
    return {reachable,message:reachable?'TCP 端口已接通，未验证数据库登录':'端口无法连接，检查容器日志或稍后重试'};
  }
  try{
    const response=await get('http://127.0.0.1:'+row.port+'/',{redirect:'manual',signal:AbortSignal.timeout(4000)});
    await response.body?.cancel();
    const code=response.status;
    const reachable=code>=200 && code<400 || [401,403].includes(code);
    return {reachable,message:'HTTP '+code+(reachable?' · 服务有响应':' · 请检查初始化状态及日志')};
  }catch{return {reachable:false,message:'未收到 HTTP 响应，请稍后重试或检查容器日志'};}
}
