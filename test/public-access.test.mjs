import test from 'node:test';
import assert from 'node:assert/strict';
import {startPanel} from './helpers.mjs';
import {adminName,publicHost,entryGate,validPort} from '../src/access.mjs';
import {hashPassword,passwordRecordToString} from '../src/auth.mjs';

test('域名、账号和端口必须合法，拒绝路径和注入字符',()=>{
  assert.equal(publicHost('My.Panel.Example'),'my.panel.example');
  assert.equal(publicHost('192.0.2.42'),'192.0.2.42');
  for(const x of ['127.0.0.999','/etc/passwd','https://panel.example','localhost','x.invalid:443','a.test\n','--x.test','a..test','*.test'])assert.throws(()=>publicHost(x));
  for(const x of ['bad name','foo\n','-x','1user','a'.repeat(33)])assert.throws(()=>adminName(x));
  for(const p of [443,0,65536,18443.5])assert.throws(()=>validPort(p,1024));
});

test('入口需与主机一致，短路径不泄露，入口凭据不能替代会话',()=>{
  const host='panel.example',port=18443,entry='b'.repeat(48);
  const gate=entryGate({host,port,entry},(_,res)=>res.writeHead(200));
  function call(url,headers={},method='GET'){
    const out={setHeader(){},end(){},writeHead(status,fields){this.status=status;this.fields=fields;}};
    gate({method,url,headers:{host:host+':'+port,...headers}},out);
    return out;
  }
  assert.equal(call('/').status,404);
  assert.equal(call('/'+entry,{host:'other.example:18443'}).status,404);
  assert.equal(call('/'+entry,{},'POST').status,404);
  const result=call('/'+entry);
  assert.equal(result.status,303);
  assert.equal(result.fields.Location,'/');
  const full=result.fields['Set-Cookie'];
  assert.match(full,/Secure; HttpOnly; Path=\/; SameSite=Strict/);
  assert.ok(!full.includes(entry));
  const cookie=full.split(';')[0];
  assert.equal(call('/',{cookie}).status,200);
  assert.equal(call('/api/meta',{cookie,authorization:'Bearer test'}).status,404);
  assert.equal(call('/api/meta',{cookie,origin:'https://evil.example'}).status,404);
  assert.equal(call('/',{cookie:cookie+'b'}).status,404);
});

test('自定义用户名必须与密码匹配，共享限速，旧的仅密码请求不可绕过',async t=>{
  const password='dedicated-test-only-123';
  const env={PANEL_AUTH_MODE:'password',PANEL_ADMIN_USER:'operator',PANEL_PASSWORD_HASH:passwordRecordToString(await hashPassword(password))};
  const p=await startPanel({env});t.after(()=>p.close());
  const login=username=>p.request('/api/auth/login',{method:'POST',body:{username,password},auth:false});
  assert.equal((await login()).status,401);
  assert.equal((await login('admin')).status,401);
  const ok=await login('operator');
  assert.equal(ok.status,200);assert.equal(ok.data.account,'operator');
  for(let i=0;i<4;i++)assert.equal((await login('invalid'+i)).status,401);
  assert.equal((await login('other')).status,429);
  assert.equal((await login('operator')).status,429);
});
