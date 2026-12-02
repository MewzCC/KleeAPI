/** 其他平台的模拟网关测试不读取这台电脑实际登录的 ChatGPT 账号。 */
export const disconnectedCodex=()=>({snapshot:async()=>({accounts:[],models:[],error:null}),close:async()=>{}});
