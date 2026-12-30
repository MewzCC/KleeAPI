import {createHash,randomUUID} from 'node:crypto';
import {crc32} from 'node:zlib';
import {ApiError,requestJSON,upstreamFetch} from '../app/http.mjs';

// 历史附件只参与对话匹配。当前截图单独上传，不能把 base64 写进提示词或缓存。
export function prepareAttachments(messages) {
  const images = new Map();
  const last = messages.findLastIndex(m=>!['system','developer'].includes(m.role));
  let start = last;
  if (messages[last]?.role==='tool') {
    while (start>0 && ['tool','system','developer'].includes(messages[start-1].role)) start--;
  }
  for (const [i,m] of messages.entries()) {
    if (!Array.isArray(m.content)) continue;
    m.content = m.content.map(part=>{
      if (typeof part==='string') return {type:'text',text:part};
      if (['input_text','output_text'].includes(part?.type)) return {type:'text',text:part.text};
      const file = part?.file ?? part;
      const isFile = ['file','input_file'].includes(part?.type);
      if (!isFile && !['image_url','image','input_image'].includes(part?.type)) return part;
      const data = isFile ? file.file_data : part.image_url?.url ?? part.image_url ?? part.url;
      const raw = typeof data==='string' ? data : '';
      const digest = createHash('sha256').update(raw || JSON.stringify(part)).digest('hex');
      const match = /^data:([^;,]+)(?:;charset=utf-8)?;base64,/i.exec(raw);
      const mime = match?.[1].toLowerCase();
      if (isFile && mime && /^(text\/|application\/json$)/.test(mime)) {
        return {type:'text',text:'Attached file (data):\n'+Buffer.from(raw.slice(match[0].length),'base64').toString('utf8')};
      }
      const current = i>=start && i<=last && ['user','tool'].includes(m.role);
      const image = /^image\/(png|jpeg|webp|gif)$/.test(mime);
      if (current && image) images.set(digest,{mime,raw:raw.slice(match[0].length)});
      const label = image || !isFile ? 'image' : 'file';
      return {type:'text',text:current && !image ?
        '[Unavailable '+label+' attachment. Tell the user to provide inline PNG/JPEG or text if needed. '+digest+']' :
        '['+label+' attachment '+digest+']'};
    });
  }
  return images;
}

export async function uploadImage({mime,raw},origin,headers,signal) {
  const bytes = Buffer.from(raw,'base64');
  if (!bytes.length) throw new ApiError('图片数据为空',400,'invalid_request');
  const post = (path,body)=>requestJSON(new URL('/api/ide/v1/'+path,origin).href,{
    method:'POST',headers:{...headers,Accept:'application/json'},body:{...body,biz_type:'image'},signal,
  });
  const meta = await post('get_resource_upload_url',{targets:[randomUUID()+'.'+mime.slice(6)]});
  const info = meta.data ?? meta;
  const store = info.store_infos?.[0];
  const host = info.upload_hosts?.[0];
  const id = store?.store_uri;
  if (!id || !store.auth || !info.session_key || typeof host!=='string' || !/^[\w.-]+\.bytedancevod\.com$/i.test(host))
    throw new ApiError('图片上传地址无效',502,'invalid_upstream_response');
  // 存储端只接收临时上传授权，不转发账号令牌。
  const response = await upstreamFetch('https://'+host+'/'+id.replace(/^\/+/,''),{
    method:'PUT',signal,body:bytes,headers:{Authorization:store.auth,'Content-Type':mime,
      'Content-CRC32':crc32(bytes).toString(16).padStart(8,'0')},
  });
  await response.body?.cancel();
  if (!response.ok) throw new ApiError('图片上传失败',502,'upstream_http_error');
  const commit = await post('commit_resource_upload_result',{oids:[id],success_oids:[id],session_key:info.session_key});
  return {type:'image',image_id:commit.data?.override_resource_id || commit.override_resource_id || store.override_resource_id || id};
}
