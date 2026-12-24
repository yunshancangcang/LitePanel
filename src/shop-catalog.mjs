// Only reviewed, fixed sources. A release may change a version and digest, never the recipe.
import { PanelError } from './errors.mjs';
export const RECIPES = [
  { id:'kuma', name:'Uptime Kuma', repo:'louislam/uptime-kuma', group:'必备', category:'运维', port:18301, target:3001,
    mounts:['/app/data'], description:'监控网站、接口和证书，到期或离线时收到提醒。', hint:'首次打开创建管理员。未挂载 Docker 套接字。' },
  { id:'homepage', name:'Homepage', repo:'gethomepage/homepage', keepV:true, group:'必备', category:'运维', port:18302, target:3000,
    mounts:['/app/config'], description:'把常用服务、书签和状态汇总到个人主页。', hint:'默认只接受本地访问。通过同端口隧道打开，未挂载 Docker 套接字。' },
  { id:'it-tools', name:'IT-Tools', repo:'corentinth/it-tools', group:'必备', category:'工具', port:18303, target:80,
    mounts:[], description:'在浏览器中处理 JSON、时间戳、文本和编码。', hint:'静态工具箱，无持久卷。' },
  { id:'vaultwarden', name:'Vaultwarden', repo:'dani-garcia/vaultwarden', group:'必备', category:'安全', port:18304, target:80,
    mounts:['/data'], description:'自托管密码库，适合管理个人账号与密钥。', hint:'仅限可信单用户机器。先通过 localhost 建号，正式使用前关闭注册、配置 HTTPS 和加密备份。' },
  { id:'memos', name:'Memos', repo:'usememos/memos', group:'推荐', category:'效率', port:18305, target:5230,
    mounts:['/var/opt/memos'], description:'记录短笔记、运维备忘和随手想法。', hint:'首次访问完成账号初始化，定期备份数据卷。' },
  { id:'freshrss', name:'FreshRSS', repo:'FreshRSS/FreshRSS', group:'推荐', category:'阅读', port:18306, target:80,
    mounts:['/var/www/FreshRSS/data','/var/www/FreshRSS/extensions'], description:'订阅博客与项目动态，集中阅读 RSS 更新。', hint:'首次打开按向导完成初始化，单机可选 SQLite。' },
  { id:'stirling', name:'Stirling PDF', repo:'Stirling-Tools/Stirling-PDF', group:'推荐', category:'工具', port:18307, target:8080,
    mounts:['/configs','/usr/share/tessdata'], description:'在自己的服务器上拆分、合并和转换 PDF。', hint:'镜像较大，启动需要时间。低内存机器请先检查可用资源。' },
  { id:'actual', name:'Actual Budget', repo:'actualbudget/actual', group:'推荐', category:'效率', port:18308, target:5006,
    mounts:['/data'], description:'记录收支，管理个人预算和账本。', hint:'通过 localhost 或 HTTPS 打开并设置密码，定期备份账本。' }
].map(item => Object.freeze({ keepV:false, ...item, image:'ghcr.io/' + item.repo.toLowerCase() }));
export function recipe(id) {
  const app = RECIPES.find(r => r.id === id);
  if (!app) throw new PanelError(400, '应用不在商店清单中');
  return app;
}
export function shopTarget(action, body) {
  const app = recipe(body.id);
  const install = action === 'shop.install';
  const fields = install ? ['id','port','tag','digest'] : ['id','container'];
  if (!['shop.install','shop.start','shop.stop'].includes(action) ||
      Object.keys(body).some(k => !fields.includes(k))) throw new PanelError(400,'商店操作或参数不受支持');
  if (install) {
    if (!Number.isInteger(body.port) || body.port < 18000 || body.port > 18999)
      throw new PanelError(400,'端口应为 18000 到 18999 的整数');
    if (!/^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-f0-9]{7})?$/.test(String(body.tag)) ||
        typeof body.tag !== 'string' || typeof body.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(body.digest))
      throw new PanelError(400,'镜像版本或摘要无效');
    return {target:app.id,summary:`安装 ${app.name} · ${body.tag}，仅绑定 127.0.0.1:${body.port} → ${app.target}，使用 ${app.image}@${body.digest}`};
  }
  if (typeof body.container !== 'string' || !/^[a-f0-9]{64}$/.test(body.container)) throw new PanelError(400,'容器编号无效');
  return {target:app.id,summary:`${action === 'shop.start' ? '启动' : '停止'} ${app.name} · ${body.container.slice(0,12)}`};
}

