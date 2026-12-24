import { shopTarget } from './shop-catalog.mjs';
import { createHash } from 'node:crypto';
import { PanelError } from './errors.mjs';
import {
  normalizeRel, normalizeName, normalizeDomain, normalizePort, normalizeTls, normalizeBackupKind,
  normalizeBackupSource, normalizeBackupId, normalizeSnapshotId, normalizeTemplateId, unitAllowed, containerAllowed,
  normalizeProjectName, composeProjectAllowed, normalizeCommit, normalizeArtifactId, normalizeWafMode, normalizeSiteMode,
  normalizeTrashId, normalizeFleetNodeId, normalizeFleetName, normalizeFleetUrl, normalizeFleetToken,
} from './validate.mjs';

const DOCKER_LABEL = { start: '启动', stop: '停止', restart: '重启' };
const TLS_LABEL = { auto: '自动 HTTPS', internal: '内部自签证书', off: '仅 HTTP' };
const COMPOSE_LABEL = {
  up: '启动 Compose 项目', pull: '拉取 Compose 镜像', stop: '停止 Compose 项目', restart: '重启 Compose 项目',
  update: '更新 Compose 项目（拉取+重建，失败自动回滚）', rollback: '回滚 Compose 项目到上一快照',
};
const WAF_LABEL = { observe: '观察模式（DetectionOnly）', protect: '防护模式（On）', revoke: '撤销 WAF 配置' };
const SITE_LABEL = { preview: '隔离预览', publish: '发布', rollback: '回滚' };

export const MUTATION_ACTIONS = Object.freeze([
  'files.mkdir', 'files.write', 'files.upload', 'files.delete',
  'files.rename', 'files.move', 'files.copy', 'files.trash',
  'files.restore', 'files.purge', 'files.trash.empty', 'files.trash.prune',
  'fleet.add', 'fleet.update', 'fleet.remove',
  'systemd.restart', 'docker.start', 'docker.stop', 'docker.restart',
  'caddy.apply', 'caddy.delete',
  'compose.up', 'compose.pull', 'compose.stop', 'compose.restart', 'compose.update', 'compose.rollback',
  'waf.observe', 'waf.protect', 'waf.revoke',
  'site.preview', 'site.publish', 'site.rollback',
  'backup.create', 'backup.restore', 'backup.rollback', 'backup.delete', 'backup.drill',
  'alerts.silence', 'notify.test',
  'settings.update', 'templates.apply', 'environment.install', 'shop.publish', 'shop.remove', 'shop.install', 'shop.start', 'shop.stop',
]);

function gitProjectAllowed(value, projects) {
  const name = normalizeProjectName(value, '静态站点项目名称');
  if (!Array.isArray(projects) || !projects.some((item) => item.name === name)) {
    throw new PanelError(400, '静态站点项目不在白名单中（PANEL_GIT_PROJECTS）');
  }
  return name;
}

// 载荷稳定序列化（键排序）后取 SHA-256，用于把一次性确认绑定到目标与内容/参数摘要。
function stableValue(value) {
  if (Array.isArray(value)) return value.map((item) => stableValue(item));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = stableValue(value[key]);
    }
    return out;
  }
  return value;
}

export function payloadDigest(payload) {
  return createHash('sha256').update(JSON.stringify(stableValue(payload ?? {}))).digest('hex');
}

// 把操作与载荷规范化为 { target, summary, digest }。确认签发与实际写入共用它，保证目标一致。
export function canonicalTarget(action, payload, config) {
  const body = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload : {};
  return { ...resolveCanonical(action, body, config), digest: payloadDigest(body) };
}

function resolveCanonical(action, body, config) {
  switch (action) {
    case 'environment.install':
      if(Object.keys(body).length!==1 || body.engine!=='rootless')throw new PanelError(400,'仅支持固定的 Rootless Docker 安装任务');
      return {target:'litepanel-shop',summary:'安装独立 Docker 29.10.2，添加系统依赖与专用用户，启用用户级引擎和商店服务。保留已有 Docker。'};
    case 'shop.publish':
    case 'shop.remove':
    case 'shop.install':
    case 'shop.start':
    case 'shop.stop':
      return shopTarget(action,body);
    case 'files.mkdir': {
      const target = normalizeRel(body.path);
      return { target, summary: `在受限文件目录中创建文件夹：${target}` };
    }
    case 'files.write': {
      const target = normalizeRel(body.path);
      return { target, summary: `写入（新建或覆盖）文件：${target}` };
    }
    case 'files.upload': {
      const dir = normalizeRel(body.path ?? '', { allowEmpty: true });
      const name = normalizeName(body.name);
      const target = dir ? `${dir}/${name}` : name;
      return { target, summary: `上传文件到：${target}` };
    }
    case 'files.delete': {
      const target = normalizeRel(body.path);
      return { target, summary: `删除文件或空文件夹（移入回收站，可恢复）：${target}` };
    }
    case 'files.rename': {
      const target = normalizeRel(body.path);
      const name = normalizeName(body.name);
      return { target, summary: `重命名：${target} → ${name}（不覆盖已有目标）` };
    }
    case 'files.move':
    case 'files.copy': {
      const from = normalizeRel(body.path);
      const to = normalizeRel(body.to ?? '', { allowEmpty: true });
      const verb = action === 'files.move' ? '移动' : '复制';
      return { target: `${from}|${to || '.'}`, summary: `${verb}：${from} → 目录 ${to || '（根目录）'}（不覆盖已有目标）` };
    }
    case 'files.trash': {
      const target = normalizeRel(body.path);
      return { target, summary: `删除（递归移入回收站，可在保留期内恢复）：${target}` };
    }
    case 'files.restore': {
      const target = normalizeTrashId(body.id);
      return { target, summary: `从回收站恢复条目：${target}` };
    }
    case 'files.purge': {
      const target = normalizeTrashId(body.id);
      return { target, summary: `永久删除回收站条目：${target}（不可恢复）` };
    }
    case 'files.trash.empty':
      return { target: 'trash', summary: '清空回收站（永久删除全部条目，不可恢复）' };
    case 'files.trash.prune':
      return { target: 'trash', summary: '清理回收站中已过期的条目（永久删除，不可恢复）' };
    case 'fleet.add': {
      const name = normalizeFleetName(body.name);
      const url = normalizeFleetUrl(body.url);
      if (body.token !== undefined && body.token !== '') normalizeFleetToken(body.token);
      return { target: url, summary: `接入 Fleet 节点「${name}」（${url}）：仅保存只读访问令牌（加密存储），中心不保存写权限` };
    }
    case 'fleet.update': {
      const target = normalizeFleetNodeId(body.id);
      if (body.name !== undefined) normalizeFleetName(body.name);
      if (body.url !== undefined) normalizeFleetUrl(body.url);
      if (body.token !== undefined && body.token !== '') normalizeFleetToken(body.token);
      return { target, summary: `更新 Fleet 节点 ${target}${body.token ? '（轮换只读令牌）' : ''}` };
    }
    case 'fleet.remove': {
      const target = normalizeFleetNodeId(body.id);
      return { target, summary: `移除 Fleet 节点并吊销令牌：${target}（不影响节点自身）` };
    }
    case 'systemd.restart': {
      const target = unitAllowed(body.unit, config.systemdUnits);
      return { target, summary: `重启 systemd 服务：${target}` };
    }
    case 'docker.start':
    case 'docker.stop':
    case 'docker.restart': {
      const target = containerAllowed(body.name, config.dockerContainers);
      const verb = action.split('.')[1];
      return { target, summary: `${DOCKER_LABEL[verb]} Docker 容器：${target}` };
    }
    case 'caddy.apply': {
      const domain = normalizeDomain(body.domain);
      const port = normalizePort(body.port);
      const tls = normalizeTls(body.tls);
      return {
        target: `${domain}|${port}|${tls}`,
        summary: `为 ${domain} 生成反代配置：转发到 127.0.0.1:${port}（${TLS_LABEL[tls]}），写入前会校验，失败自动回滚`,
      };
    }
    case 'caddy.delete': {
      const domain = normalizeDomain(body.domain);
      return { target: domain, summary: `删除站点配置：${domain}（删除前校验整体配置，失败自动恢复）` };
    }
    case 'compose.up':
    case 'compose.pull':
    case 'compose.stop':
    case 'compose.restart':
    case 'compose.update':
    case 'compose.rollback': {
      const target = composeProjectAllowed(body.name, config.composeProjects);
      const verb = action.split('.')[1];
      return { target, summary: `${COMPOSE_LABEL[verb]}：${target}（仅预配白名单目录、固定 compose 子命令，不执行仓库脚本）` };
    }
    case 'waf.observe':
    case 'waf.protect':
    case 'waf.revoke': {
      const domain = normalizeDomain(body.domain);
      const mode = action.split('.')[1];
      const target = `${domain}|${mode}`;
      const tail = mode === 'revoke' ? '移除站点内的 WAF import 与 Coraza 规则文件，校验失败自动回滚' : `写入 Coraza ${WAF_LABEL[mode]} 规则并更新站点 import，校验失败自动回滚`;
      return { target, summary: `${WAF_LABEL[mode]}：${domain}（${tail}）` };
    }
    case 'site.preview': {
      const project = gitProjectAllowed(body.project, config.gitProjects);
      const commit = normalizeCommit(body.commit);
      return { target: `${project}@${commit}`, summary: `为受信项目 ${project} 创建隔离静态预览：固定提交 ${commit}（仅 git 归档，不执行仓库脚本）` };
    }
    case 'site.publish': {
      const project = gitProjectAllowed(body.project, config.gitProjects);
      const previewId = normalizeArtifactId(body.previewId, 'preview');
      return { target: `${project}|${previewId}`, summary: `发布静态站点 ${project}：预览 ${previewId}（原子切换，失败回滚旧版本）` };
    }
    case 'site.rollback': {
      const project = gitProjectAllowed(body.project, config.gitProjects);
      return { target: project, summary: `回滚静态站点 ${project} 到上一已发布版本` };
    }
    case 'backup.create': {
      const kind = normalizeBackupKind(body.kind);
      const source = normalizeBackupSource(kind, body.path);
      return {
        target: `${kind}:${source || '.'}`,
        summary: kind === 'sqlite' ? `备份 SQLite 数据库：${source}` : `备份目录：${source || '（整个受限文件目录）'}`,
      };
    }
    case 'backup.restore': {
      const target = normalizeBackupId(body.id);
      return { target, summary: `从备份恢复：${target}（同名文件将被覆盖）` };
    }
    case 'backup.rollback': {
      const target = normalizeSnapshotId(body.id);
      return { target, summary: `一键回退到恢复前快照：${target}（回退前会自动保存当前状态为新的安全快照）` };
    }
    case 'backup.delete': {
      const target = normalizeBackupId(body.id);
      return { target, summary: `永久删除备份文件：${target}` };
    }
    case 'backup.drill':
    case 'alerts.silence':
    case 'notify.test': {
      if (action === 'backup.drill') {
        const target = normalizeBackupId(body.id);
        return { target, summary: `恢复演练：${target}（在隔离沙箱解包并逐文件复核 SHA-256，不改动现有文件）` };
      }
      if (action === 'alerts.silence') {
        const minutes = Number(body.minutes);
        if (!Number.isInteger(minutes) || minutes < 0 || minutes > 10080) {
          throw new PanelError(400, '静默分钟数必须是 0-10080 的整数（0 表示取消静默）');
        }
        return {
          target: `mute:${minutes}`,
          summary: minutes === 0 ? '取消告警静默（恢复外部通知）' : `告警静默 ${minutes} 分钟（期间不发送外部通知，仍记录告警历史）`,
        };
      }
      return { target: 'test', summary: '向已配置的外部通知通道发送一条固定模板测试通知' };
    }
    case 'settings.update':
      return { target: 'settings', summary: '更新面板设置（告警 / 定时备份 / 外部通知）' };
    case 'templates.apply': {
      const id = normalizeTemplateId(body.id);
      const dir = normalizeRel(body.path ?? '', { allowEmpty: true });
      return { target: `${id}:${dir}`, summary: `应用模板 ${id}，写入目录：${dir || '（受限文件目录根）'}（不会覆盖已有文件）` };
    }
    default:
      throw new PanelError(400, '不支持的敏感操作');
  }
}

export function isMutationAction(action) {
  return MUTATION_ACTIONS.includes(action);
}
