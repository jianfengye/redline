import type { AgentModelOption } from './aiReviewCore';

export const localBridgeStatusCommand = 'redlineLocalAi.status';
export const localBridgeLoginCommand = 'redlineLocalAi.login';
export const localBridgeModelsCommand = 'redlineLocalAi.listModels';
export const localBridgeRunCommand = 'redlineLocalAi.runPrompt';
export const localBridgeCancelCommand = 'redlineLocalAi.cancelPrompt';
export const localBridgeProgressCommand = 'redline.pushAiReviewProgress';

export interface LocalBridgeStatus {
  installed: boolean;
  authenticated: boolean;
  binary?: string;
}

export interface LocalBridgeRunRequest {
  requestId: string;
  prompt: string;
  model?: string;
}

export interface LocalBridgeProgressPayload {
  requestId: string;
  statusText?: string;
  logLine?: string;
}

export type LocalBridgeModelsResult = AgentModelOption[];

export type LocalBridgeRunResult =
  | { ok: true; output: string }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled?: false; error: string };
