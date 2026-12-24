// Only reviewed, fixed sources. A release may change a version and digest, never the recipe.
import {bundled} from './shop-lock.mjs';
import { PanelError } from './errors.mjs';
export const RECIPES = [
  {"id":"nginx","name":"Nginx","repo":"nginx/docker-nginx","category":"网站","target":80,"port":18309,"mounts":["/usr/share/nginx/html"],"description":"部署轻量静态站，支持在线发布单页 HTML。","hint":"安装后在商店选择发布首页。只覆盖 index.html。","group":"必备","keepV":false,"image":"docker.io/library/nginx","hub":true,"secret":false},
  {"id":"postgres","name":"PostgreSQL","repo":"docker-library/postgres","category":"数据库","target":5432,"port":18310,"mounts":["/var/lib/postgresql/data"],"description":"部署 PostgreSQL 17，适合保存业务数据。","hint":"默认用户与库名为 postgres。仅空卷首次初始化密码，重装保留原密码。","group":"必备","keepV":false,"image":"docker.io/library/postgres","hub":true,"secret":true},
  {"id":"redis","name":"Redis","repo":"redis/docker-library-redis","category":"数据库","target":6379,"port":18311,"mounts":["/data"],"description":"启用密码和 AOF 持久化的 Redis 8。","hint":"使用数据库客户端连接映射端口。每次重新创建容器均使用本次设置的密码。","group":"必备","keepV":false,"image":"docker.io/library/redis","hub":true,"secret":true},
  {"id":"changedetection","name":"ChangeDetection.io","repo":"dgtlmoon/changedetection.io","category":"运维","target":5000,"port":18312,"mounts":["/datastore"],"description":"监控网页内容变动，比较前后差异。","hint":"先设置访问密码。内置 HTTP 抓取，不含独立浏览器。","group":"推荐","keepV":false},
  {"id":"opengist","name":"Opengist","repo":"thomiceli/opengist","category":"开发","target":6157,"port":18313,"mounts":["/opengist"],"description":"托管代码片段与团队常用命令。","hint":"首位注册者成为管理员。仅开放 Web 端口。","group":"推荐","keepV":false},
  {"id":"kanboard","name":"Kanboard","repo":"kanboard/kanboard","category":"效率","target":80,"port":18314,"mounts":["/var/www/app/data","/var/www/app/plugins","/etc/nginx/ssl"],"description":"用看板安排项目任务和进度。","hint":"首次登录立即修改默认管理密码，默认使用 SQLite。","group":"推荐","keepV":true},
  {"id":"mealie","name":"Mealie","repo":"mealie-recipes/mealie","category":"生活","target":9000,"port":18315,"mounts":["/app/data"],"description":"管理菜谱、用餐计划及购物清单。","hint":"使用本地 SQLite。首次使用请更改管理员凭据。","group":"推荐","keepV":true},
  {"id":"trilium","name":"Trilium Notes","repo":"TriliumNext/Trilium","category":"效率","target":8080,"port":18316,"mounts":["/home/node/trilium-data"],"description":"搭建分层笔记和个人知识库。","hint":"在首次启动页面选择新建并设置密码。","group":"推荐","keepV":true},
  {"id":"silverbullet","name":"SilverBullet","repo":"silverbulletmd/silverbullet","category":"效率","target":3000,"port":18317,"mounts":["/space"],"description":"浏览器中的 Markdown 笔记空间。","hint":"默认未配置认证。仅限单用户可信主机通过隧道访问。","group":"推荐","keepV":false},
  {"id":"sftpgo","name":"SFTPGo","repo":"drakkan/sftpgo","category":"文件","target":8080,"port":18318,"mounts":["/srv/sftpgo","/var/lib/sftpgo"],"description":"用 WebClient 管理文件共享及用户。","hint":"访问 /web/admin 创建管理员。此模板仅提供 Web 服务，未发布 SFTP 端口。","group":"推荐","keepV":true},
  {"id":"komga","name":"Komga","repo":"gotson/komga","category":"阅读","target":25600,"port":18319,"mounts":["/config","/data"],"description":"整理漫画与电子书，在线阅读。","hint":"首次打开设置管理员。需另行向 /data 对应的数据卷导入书籍。","group":"推荐","keepV":false},
  {"id":"navidrome","name":"Navidrome","repo":"navidrome/navidrome","category":"媒体","target":4533,"port":18320,"mounts":["/data","/music"],"description":"管理个人音乐库和播放列表。","hint":"首次使用创建账号。需另行向 /music 对应的数据卷导入自己的音频。","group":"推荐","keepV":false},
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
].map(item => Object.freeze({ keepV:false, image:'ghcr.io/' + item.repo.toLowerCase(), ...item }));
export function recipe(id) {
  const app = RECIPES.find(r => r.id === id);
  if (!app) throw new PanelError(400, '应用不在商店清单中');
  return app;
}
export function shopTarget(action, body) {
  const app = recipe(body.id);
  const install = action === 'shop.install';
  const publish=action==='shop.publish';
  const fields=install?['id','port','tag','digest',...(app.secret?['password']:[])]:['id','container',...(publish?['html']:[])];
  if(publish && (app.id!=='nginx'||typeof body.html!=='string'||!body.html.trim()||Buffer.byteLength(body.html)>32768))
    throw new PanelError(400,'仅可向 Nginx 发布不超过 32 KiB 的 HTML 首页');
  if(install && app.secret && (typeof body.password!=='string'||!/^[A-Za-z0-9_.!@%+=-]{16,96}$/.test(body.password)))
    throw new PanelError(400,'请使用 16–96 位密码，支持字母、数字与 _.!@%+=-');
  if (!['shop.install','shop.start','shop.stop','shop.remove','shop.publish'].includes(action) ||
      Object.keys(body).some(k => !fields.includes(k))) throw new PanelError(400,'商店操作或参数不受支持');
  if (install) {
    if (!Number.isInteger(body.port) || body.port < 18000 || body.port > 18999)
      throw new PanelError(400,'端口应为 18000 到 18999 的整数');
    if ((app.hub ? body.tag!==bundled[app.id].tag : !/^v?\d{1,4}\.\d{1,4}\.\d{1,4}(?:-[a-f0-9]{7})?$/.test(String(body.tag))) ||
        typeof body.tag !== 'string' || typeof body.digest !== 'string' || !/^sha256:[0-9a-f]{64}$/.test(body.digest))
      throw new PanelError(400,'镜像版本或摘要无效');
    return {target:app.id,summary:`安装 ${app.name} · ${body.tag}，仅绑定 127.0.0.1:${body.port} → ${app.target}，使用 ${app.image}@${body.digest}`};
  }
  if (typeof body.container !== 'string' || !/^[a-f0-9]{64}$/.test(body.container)) throw new PanelError(400,'容器编号无效');
  if(publish)return {target:app.id,summary:'覆盖 Nginx 首页 index.html，共 '+Buffer.byteLength(body.html)+' 字节。'};
  return {target:app.id,summary:`${action === 'shop.remove' ? '移除容器并保留数据卷' : action === 'shop.start' ? '启动' : '停止'} ${app.name} · ${body.container.slice(0,12)}`};
}

