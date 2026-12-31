import type { StackExecutionScope } from '../src/shared/dto/stack-execution.js';

export interface WatchGroup {
  ownerId: string;
  epoch: number;
  group: string;
  members: string;
  attempts: [string, number | null][];
}

export interface SourceRenewal extends StackExecutionScope, WatchGroup {
  registration: string;
  stop: string | null;
  previous: string;
  current: string;
  savedStart: string;
  currentStart: string;
  parent: string | null;
  digest: string;
}
type Member = { handleKey: string; generation?: string | null; pid?: number | null };
export function renewalRegistration(directory: string, registeredAt: string): string;
export function renewalMembers(apps: Member[]): string;
export function renewalDigest(receipt: Omit<SourceRenewal, 'digest'>): string;
export function sourceRenewalBase(chain: SourceRenewal[] | undefined, scope: StackExecutionScope, start: string,
  validation?: { stop?: string | null; registration?: string; ownerId?: string; epoch?: number; apps?: Member[]; accepted?: SourceRenewal[] }): string;
