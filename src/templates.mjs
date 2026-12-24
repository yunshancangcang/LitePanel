import { PanelError } from './errors.mjs';
import { normalizeRel, normalizeTemplateId } from './validate.mjs';

// 应用模板：只在受限文件目录内写出草稿文件，不执行部署命令、不覆盖已有文件。
export const TEMPLATES = Object.freeze([
  {
    id: 'static-landing',
    name: '静态欢迎页',
    description: '生成一个不依赖外部资源的单文件中文引导页，可直接作为静态站点首页。',
    note: '仅写入静态 HTML 文件，未配置任何 Web 服务器。',
    files: [{
      name: 'index.html',
      content: `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>站点已就绪</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #071015; color: #e8f4f2; font-family: system-ui, "Microsoft YaHei", sans-serif; }
    main { max-width: 560px; padding: 32px; text-align: center; }
    h1 { font-size: 26px; margin: 0 0 12px; }
    p { color: #8ea9ad; line-height: 1.8; margin: 8px 0; }
  </style>
</head>
<body>
  <main>
    <h1>站点已就绪</h1>
    <p>这是由 LitePanel 应用模板生成的静态首页，请替换为你的内容。</p>
    <p>如需反向代理，可在“网站”页生成 Caddy 配置。</p>
  </main>
</body>
</html>
`,
    }],
  },
  {
    id: 'compose-web',
    name: 'Docker Compose Web 草稿',
    description: '生成 docker-compose.yml 草稿：nginx 与 whoami 均只绑定到本机回环端口。',
    note: '仅生成草稿文件，不会自动创建或启动容器；使用前请人工检查镜像与端口。',
    files: [{
      name: 'docker-compose.yml',
      content: `# LitePanel 应用模板草稿：使用前请人工检查并自行执行 docker compose up -d
services:
  web:
    image: nginx:1.27-alpine
    restart: unless-stopped
    ports:
      - "127.0.0.1:8080:80"
  demo:
    image: traefik/whoami:v1.10
    restart: unless-stopped
    ports:
      - "127.0.0.1:8081:80"
`,
    }],
  },
  {
    id: 'node-systemd',
    name: 'Node 服务 systemd 单元草稿',
    description: '生成一个非 root 运行的 systemd 单元示例文件，供手工调整后由管理员安装到 /etc/systemd/system。',
    note: '仅生成示例文件，不会写入 /etc/systemd/system，也不会调用 systemctl。',
    files: [{
      name: 'node-app.service.example',
      content: `# LitePanel 模板草稿：请按实际路径和用户修改后，由管理员安装并 daemon-reload
[Unit]
Description=My Node.js App
After=network.target

[Service]
Type=simple
User=nodeapp
Group=nodeapp
WorkingDirectory=/srv/nodeapp
ExecStart=/usr/bin/node /srv/nodeapp/server.mjs
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`,
    }],
  },
]);

export function listTemplates() {
  return TEMPLATES.map((template) => ({
    id: template.id,
    name: template.name,
    description: template.description,
    note: template.note,
    files: template.files.map((file) => file.name),
  }));
}

export function getTemplate(idInput) {
  const id = normalizeTemplateId(idInput);
  const template = TEMPLATES.find((item) => item.id === id);
  if (!template) throw new PanelError(404, '模板不存在');
  return template;
}

export async function applyTemplate({ files, id, path: pathInput }) {
  const template = getTemplate(id);
  const dir = normalizeRel(pathInput ?? '', { allowEmpty: true });
  const created = [];
  try {
    if (dir) await files.ensureDir(dir);
    for (const file of template.files) {
      const target = dir ? `${dir}/${file.name}` : file.name;
      const info = await files.writeNew(target, file.content);
      created.push(info.path);
    }
    return { ok: true, template: template.id, created, note: template.note, message: `已写入 ${created.length} 个模板文件，未自动部署` };
  } catch (error) {
    if (error instanceof PanelError) {
      if (created.length) error.message = `${error.message}（此前已写入：${created.join('、')}）`;
      throw error;
    }
    throw error;
  }
}
