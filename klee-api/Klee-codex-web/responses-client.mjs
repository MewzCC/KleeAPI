import {ApiError, upstreamFetch} from '../app/http.mjs';
import {readResponses, upstreamFailure} from './responses-stream.mjs';

const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
const unauthorized = () => upstreamFailure(401);

// Only use the selected account's isolated Codex process. Never inherit an API key,
// accept credentials from the HTTP caller, or persist a second copy of the token.
function credentials(status) {
  const token = status?.authToken;
  if (!['chatgpt','chatgptAuthTokens'].includes(status?.authMethod) || typeof token !== 'string' || !/^[\w.-]+$/.test(token)) throw unauthorized();
  let claims;
  try { claims = JSON.parse(Buffer.from(token.split('.')[1],'base64url')); } catch { throw unauthorized(); }
  const account = claims?.['https://api.openai.com/auth']?.chatgpt_account_id;
  if (typeof account !== 'string' || !/^[\w-]{1,256}$/.test(account)) throw unauthorized();
  return {token,account,expires:claims.exp};
}

export function createResponsesClient(runtime,fetchResponses = upstreamFetch) {
  let refreshing;
  function refresh() {
    refreshing ??= runtime.request('getAuthStatus',{includeToken:true,refreshToken:true})
      .then(credentials).finally(() => { refreshing = null; });
    return refreshing;
  }
  return async (request,options) => {
    const {signal} = options;
    signal.throwIfAborted();
    let auth = credentials(await runtime.request('getAuthStatus',{includeToken:true,refreshToken:false},{signal}));
    const account = auth.account;
    const expired = auth.expires && auth.expires*1000 <= Date.now()+30000;
    if (expired) auth = await refresh();
    const send = async () => {
      signal.throwIfAborted();
      if (auth.account !== account) throw unauthorized();
      return fetchResponses(endpoint,{
        method:'POST',redirect:'error',timeout:null,signal,
        headers:{Authorization:'Bearer '+auth.token,'ChatGPT-Account-Id':account,
          'Content-Type':'application/json',Accept:'text/event-stream',originator:'klee_api'},
        body:JSON.stringify(request),
      });
    };
    let response = await send();
    // A rejected credential cannot have generated output. Retry once only when
    // the runtime actually supplies a different token for this same account.
    if (response.status === 401 && !expired) {
      await response.body?.cancel().catch(() => {});
      const previous = auth.token;
      auth = await refresh();
      if (auth.token === previous) throw unauthorized();
      response = await send();
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw upstreamFailure(response.status);
    }
    return readResponses(response,request,options);
  };
}
