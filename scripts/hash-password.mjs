#!/usr/bin/env node
// 生成管理员密码 scrypt 哈希（从标准输入读取密码，不写入 shell 历史 / 进程参数）。零第三方依赖。
// 用法：
//   read -rs PW && printf '%s' "$PW" | node scripts/hash-password.mjs --out /var/lib/litepanel/admin-password
//   然后：chown litepanel:litepanel /var/lib/litepanel/admin-password && chmod 0600 /var/lib/litepanel/admin-password
//   在 /etc/litepanel/litepanel.env 中设置 PANEL_AUTH_MODE=password 与 PANEL_PASSWORD_FILE=/var/lib/litepanel/admin-password
// 不指定 --out 时仅把 scrypt$N$r$p$salt$hash 打印到标准输出（可填入 PANEL_PASSWORD_HASH）。
import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { hashPassword, passwordRecordToString } from '../src/auth.mjs';

const args = {};
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i];
  if (!arg.startsWith('--')) continue;
  const key = arg.slice(2);
  const next = process.argv[i + 1];
  if (next === undefined || next.startsWith('--')) args[key] = true;
  else { args[key] = next; i += 1; }
}

async function main() {
  if (args.help) {
    console.error('用法：printf \'%s\' "$PW" | node scripts/hash-password.mjs [--out <密码哈希文件>] [--min-length 8]');
    process.exit(0);
  }
  const minLength = Math.max(8, Number(args['min-length']) || 8);
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const password = Buffer.concat(chunks).toString('utf8').replace(/\r?\n$/, '');
  if (password.length < minLength) throw new Error(`密码长度至少 ${minLength} 个字符（从标准输入读取，不要作为命令行参数传入）`);
  if (password.length > 1024) throw new Error('密码长度不能超过 1024 个字符');
  const record = await hashPassword(password);
  const text = passwordRecordToString(record);
  if (args.out) {
    const outPath = path.resolve(String(args.out));
    await writeFile(outPath, `${text}\n`, { mode: 0o600, flag: 'w' });
    console.log(`已写入密码哈希文件：${outPath}（权限 0600；请确保运行面板的用户可读，例如 chown litepanel:litepanel）`);
  } else {
    console.log(text);
  }
}

main().catch((error) => {
  console.error(`生成密码哈希失败：${error.message}`);
  process.exit(1);
});
