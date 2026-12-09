import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer, request} from 'node:http';
import {once} from 'node:events';

const {createApiRelay}=await import('../deploy/website/api-relay.mjs');

async function setup(t, handler){
  const upstream=createServer(handler);
  upstream.listen(0,'127.0.0.1');await once(upstream,'listening');
  const relay=createApiRelay(upstream.address().port);
  relay.listen(0,'127.0.0.1');await once(relay,'listening');
  t.after(async()=>{
    for(const server of [relay,upstream]){
      const closed=new Promise(resolve=>server.close(resolve));
      server.closeAllConnections();await closed;
    }
  });
  const send=(path,method='GET',headers={},body)=>new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:relay.address().port,path,method,headers},res=>{
      const chunks=[];res.on('data',chunk=>chunks.push(chunk));
      res.on('end',()=>resolve({status:res.statusCode,body:Buffer.concat(chunks).toString()}));
      res.on('error',reject);
    });
    req.on('error',reject);req.end(body);
  });
  return {relay,upstream,send};
}

test('relay preserves gateway authentication and rewrites Host without trusting forwarded headers',async t=>{
  let seen;
  const {send,upstream}=await setup(t,(req,res)=>{
    seen=req;
    res.writeHead(req.headers.authorization==='Bearer klee-relay-test'?200:401);
    res.end('models');
  });
  assert.equal((await send('/v1/models')).status,401);
  assert.equal((await send('/codex/v1/models','GET',{
    Host:'cc.example:18889',Authorization:'Bearer klee-relay-test',
    'X-Forwarded-For':'127.0.0.1','Connection':'authorization',
  })).status,200);
  assert.equal(seen.url,'/codex/v1/models');
  assert.equal(seen.headers.host,'127.0.0.1:'+upstream.address().port);
  assert.equal(seen.headers['x-forwarded-for'],undefined);
});

test('management, key recovery, encoded paths and alternate methods never reach the gateway',async t=>{
  let hits=0;
  const {send}=await setup(t,(_req,res)=>{hits++;res.end('must not be visible');});
  for(const path of [
    '/','/admin','/admin/codex','/api/key/local','/api/config','/api/gateway/usage',
    '/v1/models/../../api/key/local','/v1/models/%2e%2e/%2e%2e/api/key/local',
    '/v1/%2e%2e/api/key/local','//api/key/local','/v1/models\\..\\api\\key\\local',
  ])assert.equal((await send(path)).status,404,path);
  assert.equal((await send('/v1/models','DELETE')).status,405);
  assert.equal((await send('/v1/chat/completions','GET')).status,405);
  assert.equal(hits,0);
});

test('all supported chat, Responses and image paths preserve JSON bodies and Origin',async t=>{
  const {send}=await setup(t,(req,res)=>{
    assert.equal(req.headers.origin,'https://untrusted.example');
    const chunks=[];req.on('data',chunk=>chunks.push(chunk));
    req.on('end',()=>{res.writeHead(200,{'Content-Type':'application/json'});res.end(Buffer.concat(chunks));});
  });
  for(const prefix of ['/v1','/codex/v1'])for(const route of ['/chat/completions','/responses','/images/generations']){
    const body=JSON.stringify({model:'fixture',stream:true});
    const result=await send(prefix+route,'POST',{'Content-Type':'application/json',Origin:'https://untrusted.example'},body);
    assert.equal(result.status,200);assert.equal(result.body,body);
  }
});

test('SSE is delivered before the upstream finishes and client cancellation closes the upstream',async t=>{
  let upstreamClosed;
  const closed=new Promise(resolve=>{upstreamClosed=resolve;});
  const {relay}=await setup(t,(_req,res)=>{
    res.writeHead(200,{'Content-Type':'text/event-stream'});
    res.write('data: first\n\n');
    res.on('close',upstreamClosed);
  });
  await new Promise((resolve,reject)=>{
    const req=request({hostname:'127.0.0.1',port:relay.address().port,path:'/v1/chat/completions',method:'POST'},res=>{
      res.once('data',chunk=>{assert.match(chunk.toString(),/data: first/);res.destroy();resolve();});
      res.on('error',reject);
    });
    req.on('error',reject);req.end('{}');
  });
  await Promise.race([closed,new Promise((_,reject)=>{
    const timer=setTimeout(()=>reject(Error('upstream did not close')),2000);timer.unref();
  })]);
});
