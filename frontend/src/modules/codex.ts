import type {CodexQuotaWindows,Model} from '../types'
export interface CodexState {
  available:boolean;connected:boolean;version?:string;
  account:{email:string;plan:string}|null;
  login:{id:string;url:string;status:string;expiresAt:number;message?:string}|null;
  rateLimits:{primary?:{usedPercent?:number;windowDurationMins?:number;resetsAt?:number};secondary?:{usedPercent?:number;windowDurationMins?:number;resetsAt?:number}}|null;
  quotaWindows?:CodexQuotaWindows;models:Model[];imageGeneration:boolean;
  modelsError?:string;error?:{code:string;message:string};
}
