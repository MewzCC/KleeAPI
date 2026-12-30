import type {CodexQuotaWindows,Model} from '../types'
export interface CodexProfileState {
  available:boolean;connected:boolean;version?:string;
  account:{email:string;plan:string}|null;
  login:{uid?:string;id:string;url:string;userCode?:string;status:string;expiresAt:number;message?:string}|null;
  rateLimits:{primary?:{usedPercent?:number;windowDurationMins?:number;resetsAt?:number};secondary?:{usedPercent?:number;windowDurationMins?:number;resetsAt?:number}}|null;
  quotaWindows?:CodexQuotaWindows;models:Model[];imageGeneration:boolean;renewalError?:string;
  inFlight?:number;concurrencyLimit?:number;textInFlight?:number;imageInFlight?:number;imageConcurrencyLimit?:number;quotaError?:string;modelsError?:string;error?:{code:string;message:string};
}

export interface CodexAccountState extends CodexProfileState {uid:string;enabled:boolean;duplicateOf?:string}
export interface CodexState extends CodexProfileState {accounts?:CodexAccountState[]}
