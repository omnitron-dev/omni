export interface ReplayRequest {
  recordSet: string;
  key: string;
}

export interface RecoveryObservation {
  history: { name: string; sha256: string }[];
  records: Record<string, Record<string, string>>;
  interruptedMigration?: { name: string; exitCode: number };
  replay?: ReplayRequest & { requestSha256: string; recordId: string };
}

export declare const phases: Record<'full' | 'partial', [string, string][]>;
export declare function check(ok: unknown, message: string): asserts ok;
export declare function parseStrict(input: string | Uint8Array): unknown;
export declare function encoded(value: unknown): Buffer;
export declare function digest(bytes: string | Uint8Array): string;
export declare function recoveryHistory(manifest: unknown): Record<string, string>;
export declare function replayRequests(probe: {
  runner?: string; recordSets: string[]; replayRecordSet?: string;
}): Record<string, ReplayRequest>;
export declare function checkObservation(raw: unknown, request: {
  challenge: string; phase: string; scenario?: string; recordSets: string[]; addedMigrations?: string[]; replay?: ReplayRequest;
}): RecoveryObservation;
export declare function checkObservations(values: Record<string, Record<string, RecoveryObservation>>,
  added: string[], prior: Set<string> | Record<string, string>, replayRecordSet?: string): void;
