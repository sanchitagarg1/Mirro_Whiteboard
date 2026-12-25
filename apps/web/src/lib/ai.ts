import type { AiJobInfo, AiJobState, AiProviderName, AiWorkerInfo, CreateAiJob } from '@mirro/shared';
import { ApiError, api } from './api';

/** The AI jobs API (section 6). `token`: the tab's own token (guests, eval links), or null for the sign-in. */
export const listAiJobs = (boardId: string, token: string | null) =>
  api<{ jobs: AiJobInfo[]; worker: AiWorkerInfo }>(`/api/boards/${boardId}/ai/jobs`, { token });

export const startAiJob = (boardId: string, token: string | null, request: CreateAiJob) =>
  api<{ job: AiJobInfo }>(`/api/boards/${boardId}/ai/jobs`, { method: 'POST', token, body: request });

export const cancelAiJob = (boardId: string, token: string | null, jobId: string) =>
  api<{ job: AiJobInfo }>(`/api/boards/${boardId}/ai/jobs/${jobId}/cancel`, { method: 'POST', token });

export const retryAiJob = (boardId: string, token: string | null, jobId: string) =>
  api<{ job: AiJobInfo }>(`/api/boards/${boardId}/ai/jobs/${jobId}/retry`, { method: 'POST', token });

/** Section 6's states as people read them. */
export const STATE_LABELS: Record<AiJobState, string> = {
  queued: 'Waiting for the AI',
  reading: 'Reading the board',
  thinking: 'Thinking',
  arranging: 'Arranging',
  applying: 'Applying',
  done: 'Done',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

/** The running states in order, for the progress steps. */
export const PROGRESS_STATES: readonly AiJobState[] = ['queued', 'reading', 'thinking', 'arranging', 'applying'];

/** Which AI answered. The built-in provider is always labelled as such (section 6). */
export function providerLabel(provider: AiProviderName | null): string | null {
  if (provider === 'demo') return 'Demo AI, no key set';
  if (provider === 'gemini') return 'Gemini';
  if (provider === 'groq') return 'Groq';
  return null;
}

export const JOB_KIND_LABELS: Record<AiJobInfo['kind'], string> = {
  cluster: 'Cluster stickies',
  diagram: 'Draw a diagram',
  summary: 'Summarize',
  critique: 'Review the design',
  voice: 'Voice to stickies',
};

/** How a finished job is named in a sentence ("Your AI diagram is done"). */
export const JOB_KIND_NOUNS: Record<AiJobInfo['kind'], string> = {
  cluster: 'clustering',
  diagram: 'diagram',
  summary: 'summary',
  critique: 'design review',
  voice: 'voice notes',
};

/** Voice to stickies (Bonus 2): uploads a recording as it is (audio/webm in most browsers). */
export async function uploadVoice(boardId: string, token: string | null, audio: Blob): Promise<{ job: AiJobInfo }> {
  const response = await fetch(`/api/boards/${boardId}/ai/voice`, {
    method: 'POST',
    headers: { 'content-type': audio.type || 'audio/webm', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: audio,
  });
  const data = (await response.json().catch(() => ({}))) as { error?: string; message?: string; job?: AiJobInfo };
  if (!response.ok || !data.job) {
    throw new ApiError(response.status, data.error ?? 'error', data.message ?? 'the recording could not be sent');
  }
  return { job: data.job };
}
