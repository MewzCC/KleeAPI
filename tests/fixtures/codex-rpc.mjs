import {createInterface} from 'node:readline';
const send = message => process.stdout.write(JSON.stringify(message) + '\n');
createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  if (!message.id) return;
  if (message.method === 'initialize') return send({id:message.id,result:{userAgent:'codex/0.171.0-alpha.13.2'}});
  if (message.method === 'echo') {
    send({method:'notice',params:{value:1}});
    return send({id:message.id,result:message.params});
  }
  if (message.method === 'failure') return send({id:message.id,error:{code:401,message:'access_token=secret-from-upstream'}});
  if (message.method === 'exit') return process.exit(2);
  if (message.method === 'malformed') return process.stdout.write('not json\n');
  if (message.method === 'large') return process.stdout.write('x'.repeat(4096));
  if (message.method === 'server-request') { send({id:'server-1',method:'item/commandExecution/requestApproval',params:{}}); return; }
  if (message.method === 'tool-request') {
    send({id:'tool-1',method:'item/tool/call',params:{threadId:'thread-1',turnId:'turn-1',callId:'call-1',tool:'lookup',arguments:{key:'demo'}}});
    return send({id:message.id,result:{sent:true}});
  }
  if (message.id === 'tool-1') return send({method:'tool-reply',params:message});
  if (message.id === 'server-1') return send({method:'rejected',params:{code:message.error?.code}});
});
