import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeCodexImage, generateCodexImage} from '../frontend/src/modules/codex-image.ts';

const png='iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9Zf3sAAAAASUVORK5CYII=';
test('image test sends one authenticated gateway request and decodes a downloadable image',async t=>{
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,options});
    return Response.json({data:[{b64_json:png}]});
  });
  const image=await generateCodexImage({baseURL:'http://127.0.0.1:18887',apiKey:'test-key',prompt:'  orange cat  '});
  assert.equal(calls.length,1);
  assert.equal(calls[0].url,'http://127.0.0.1:18887/v1/images/generations');
  assert.equal(calls[0].options.headers.Authorization,'Bearer test-key');
  assert.deepEqual(JSON.parse(calls[0].options.body),{model:'Klee-C/image-generation',prompt:'orange cat',n:1,response_format:'b64_json'});
  assert.equal(image.extension,'png');assert.equal(image.blob.type,'image/png');
  assert.deepEqual(new Uint8Array(await image.blob.arrayBuffer()),new Uint8Array(Buffer.from(png,'base64')));
});
test('invalid prompts and image payloads cannot become preview URLs',async()=>{
  await assert.rejects(generateCodexImage({baseURL:'',apiKey:'test',prompt:'  '}),/提示词/);
  await assert.rejects(generateCodexImage({baseURL:'',apiKey:'test',prompt:'a'.repeat(64001)}),/提示词/);
  for(const data of [undefined,[],[{url:'https://example.com/x.png'}],[{b64_json:'not base64'}],[{b64_json:btoa('<svg></svg>')}],[{b64_json:png},{b64_json:png}]]){
    assert.throws(()=>decodeCodexImage({data}),/图片/);
  }
});
test('gateway image errors stay visible and requests are never retried',async t=>{
  let calls=0;
  t.mock.method(globalThis,'fetch',async()=>{calls++;return Response.json({error:{message:'账号额度不足'}},{status:429});});
  await assert.rejects(generateCodexImage({baseURL:'',apiKey:'test',prompt:'cat'}),/账号额度不足/);
  assert.equal(calls,1);
});
test('ChatGPT workspace image tests use the exclusive API namespace',async t=>{
  let endpoint;
  t.mock.method(globalThis,'fetch',async url=>{endpoint=url;return Response.json({data:[{b64_json:png}]});});
  await generateCodexImage({baseURL:'http://127.0.0.1:18887',apiKey:'test-key',prompt:'cat',scope:'codex'});
  assert.equal(endpoint,'http://127.0.0.1:18887/codex/v1/images/generations');
});
test('cancel and timeout abort image requests',async t=>{
  t.mock.method(globalThis,'fetch',async(_url,{signal})=>new Promise((resolve,reject)=>{
    if(signal.aborted)return reject(signal.reason);
    signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
  }));
  const controller=new AbortController();
  const pending=generateCodexImage({baseURL:'',apiKey:'test',prompt:'cat',signal:controller.signal});
  controller.abort();
  await assert.rejects(pending,/已取消/);
  await assert.rejects(generateCodexImage({baseURL:'',apiKey:'test',prompt:'cat',timeoutMs:10}),/超时/);
});
