import {tlsServer} from './src/access.mjs';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPanel } from './src/app.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

// 组装启动横幅：令牌仅在“交互式 TTY + token 模式 + 未配置 PANEL_TOKEN_FILE”时显示一次；
// 任何情况下都不输出含令牌的 URL；密码模式、令牌文件模式与非交互临时令牌模式均不显示令牌。
export function startupBanner({ config, token, base, interactive = false }) {
  const lines = [
    '',
    '  LitePanel 轻量 VPS 面板已启动',
    `  地址  ${base}`,
  ];
  if (config.authMode === 'password') {
    // 密码模式不显示启动令牌
  } else if (config.tokenFile) {
    lines.push('  令牌  已保存至令牌文件（不在输出中显示）');
  } else if (interactive) {
    lines.push(`  令牌  ${token}`);
  } else {
    lines.push('  令牌  未显示（非交互运行且未设置 PANEL_TOKEN_FILE）');
  }
  lines.push(`  写入  ${config.writeEnabled ? '已开启（敏感操作仍需二次确认）' : '关闭（只读模式；设置 PANEL_ENABLE_WRITES=1 可开启）'}`);
  lines.push(`  目录  ${config.filesRoot}`);
  if (config.systemdUnits.length) lines.push(`  systemd 白名单  ${config.systemdUnits.join(', ')}`);
  if (config.dockerContainers.length) lines.push(`  Docker 白名单  ${config.dockerContainers.join(', ')}`);
  if (config.tokenFile) lines.push(`  令牌文件  ${config.tokenFile}（权限 0600，重启后复用）`);
  lines.push(`  认证模式  ${config.authMode === 'password' ? 'password（管理员密码登录 + Bearer 兼容）' : 'token（兼容旧版启动令牌）'}；会话 ${config.sessionMinutes} 分钟 / 闲置 ${config.sessionIdleMinutes} 分钟`);
  lines.push('');
  if (config.authMode === 'password') {
    lines.push('  密码模式不显示启动令牌；按 Ctrl+C 停止。');
  } else if (config.tokenFile) {
    lines.push('  令牌已持久化到令牌文件（重启后复用）；按 Ctrl+C 停止。');
  } else if (interactive) {
    lines.push('  令牌仅本次进程有效并已在上方显示一次；按 Ctrl+C 停止。');
  } else {
    lines.push('  未设置 PANEL_TOKEN_FILE：非交互启动不显示临时令牌，请设置 PANEL_TOKEN_FILE 后重启；按 Ctrl+C 停止。');
  }
  lines.push('');
  return lines;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isMain) {
  // 面板拒绝以 root 身份运行（systemd 单元使用专用非特权用户）。
  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    console.error('配置错误：LitePanel 拒绝以 root 身份运行，请使用普通用户或 systemd 的 User= 非特权用户启动。');
    process.exit(1);
  }

  const major = Number(process.versions.node.split('.')[0]);
  if (!Number.isFinite(major) || major < 22) {
    console.error(`配置错误：需要 Node.js 22 或更高版本，当前为 ${process.version}`);
    process.exit(1);
  }

  let panel;
  try {
    panel = await createPanel({ rootDir: ROOT, env: process.env });
  } catch (error) {
    console.error(error.message || error);
    process.exit(1);
  }

  const { server, config, token } = panel;

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`端口 ${config.port} 已被占用，请先停止占用该端口的进程。`);
    } else {
      console.error(error);
    }
    process.exit(1);
  });

  server.listen(config.port, config.host, () => {
    const base = `http://${config.host}:${config.port}/`;
    const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    for (const line of startupBanner({ config, token, base, interactive })) console.log(line);
  });

  let secure;
  if(process.env.PANEL_TLS_HOST){
    try{
      secure=tlsServer(panel,{
        host:process.env.PANEL_TLS_HOST,port:Number(process.env.PANEL_TLS_PORT),entry:process.env.PANEL_TLS_ENTRY,
        cert:readFileSync('/etc/litepanel/https-chain.pem'),key:readFileSync('/etc/litepanel/https-key.pem')
      });
      secure.on('error',err=>console.error('HTTPS 监听失败，保留本机访问',err.code));
      secure.listen(Number(process.env.PANEL_TLS_PORT),'0.0.0.0',()=>console.log('独立 HTTPS 入口已启动，使用 litepanel url 查看访问地址。'));
    }catch(err){console.error('HTTPS 配置无效，保留本机访问',err.message);}
  }
  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    const force = setTimeout(() => process.exit(0), 3000);
    if (typeof force.unref === 'function') force.unref();
    try {
      secure?.close();secure?.closeAllConnections();
      await panel.close();
    } catch {
      // 关闭阶段忽略个别清理错误
    }
    process.exit(0);
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, shutdown);
}
