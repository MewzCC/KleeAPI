import type { ModelCapabilities } from '../modules/model-health'
export type Platform = 'gateway' | 'workbuddy' | 'trae' | 'qoder'
export type AccountPlatform = Platform | 'codex' | 'custom'
export interface CodexQuotaWindow { usedPercent: number; remainingPercent: number; resetAt: number | null }
export interface CodexQuotaWindows { fiveHour: CodexQuotaWindow | null; weekly: CodexQuotaWindow | null }
export interface Account {
  cooldownUntil?: number;
  uid: string; nickname?: string; platform?: AccountPlatform; region?: string; enabled?: boolean; active?: boolean; status?: string;
  quotaWindows?: CodexQuotaWindows;
  credits?: number; remaining?: number; unlimited?: boolean; unit?: string; used?: number; limit?: number;
  packages?: { name?: string; type?: string; remaining?: number; limit?: number; used?: number; unit?: string; expiresAt?: number | string }[];
  checkinError?: string;
  expiresAt?: number | string; email?: string; plan?: string; source?: string; providerUid?: string;
  desktopBound?: boolean;
  deviceRegistered?: boolean;
  checkinDeviceReady?: boolean;
  models?: (string | { id: string; name?: string })[]; quotaError?: string; modelsError?: string; inFlight?: number;
  checkedIn?: boolean | null; message?: string; reward?: number | string; balanceBefore?: number; balanceAfter?: number;
  deviceCheckedIn?: boolean;
  startsAt?: number | string; endsAt?: number | string;
  errorCode?: string; hint?: string;
  checkin?: { enabled?: boolean; checkedIn?: boolean; reward?: number | string; startsAt?: number | string; endsAt?: number | string };
}
export interface Model extends ModelCapabilities { id: string; name?: string; availableAccounts?: number; canonicalIds?: string[] }
export interface Snapshot { accounts: Account[]; fetchedAt?: string | number; unit?: string; warning?: string; stopped?: boolean; platforms?: { platform: AccountPlatform; status?: string; error?: string }[]; models?: Model[] }
export interface Login { id: string; url: string; expiresAt?: number; status?: string }
export interface Catalog { data: Model[]; fetchedAt?: string; source?: string }
