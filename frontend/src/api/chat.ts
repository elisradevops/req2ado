import { httpClient } from './httpClient';
import type { QualityCheckResult } from '../components/ConditionMeter';

export interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  proposedTitle: string | null;
  proposedDescription: string | null;
  model: string | null;
  createdAt: string;
}

export async function listModels(): Promise<string[]> {
  const response = await httpClient.get<{ models: string[] }>('/chat/models');
  return response.data.models;
}

export async function getChatHistory(jobId: string, localId: string): Promise<ChatMessage[]> {
  const response = await httpClient.get<{ messages: ChatMessage[] }>(`/jobs/${jobId}/diff/${localId}/chat`);
  return response.data.messages;
}

export async function sendChatTurn(jobId: string, localId: string, message: string, model?: string): Promise<void> {
  await httpClient.post(`/jobs/${jobId}/diff/${localId}/chat`, { message, model });
}

export async function stopChatTurn(jobId: string, localId: string): Promise<void> {
  await httpClient.post(`/jobs/${jobId}/diff/${localId}/chat/stop`);
}

export interface RewriteWarning {
  code: string;
  // `high`: content was probably lost or the item became several items; `notice`: something changed that was not necessarily asked for.
  severity: 'high' | 'notice';
  detail: string;
}

/** A proposed rewrite judged against the current item: both texts scored together, plus what can be seen in the two texts. */
export interface RewriteComparison {
  // Each text as the scorer judged it. The category scores and the confidence are optional because the warnings-only answer carries none.
  before: RewriteScore;
  after: RewriteScore;
  // after - before; null when the model could not score both texts (the warnings still stand).
  delta: number | null;
  // after - before for each category both texts were scored on.
  categoryDeltas?: Record<string, number>;
  warnings: RewriteWarning[];
}

export interface RewriteScore {
  score: number | null;
  issues?: string[];
  categoryScores?: Record<string, number> | null;
  confidence?: 'high' | 'medium' | 'low' | null;
  // Graded by KB conditions: each condition's result, each category assessed without a grade, and the categories with an unmet condition.
  // Absent or null when the text was graded the older way.
  categoryStatus?: Record<string, string> | null;
  checks?: QualityCheckResult[] | null;
  failedCategories?: string[] | null;
}

// Read-only: nothing in the job changes. Throws on failure; the caller treats that as "not checked", never as "fine".
export async function checkRewrite(
  jobId: string,
  localId: string,
  // warningsOnly: only the checks that need no model, answered at once (the scored prediction can take as long as a model call).
  proposal: { proposedTitle: string | null; proposedDescription: string; warningsOnly?: boolean },
  // Aborting it (the reviewer left the item) ends the request, so a model call nobody waits for does not hold a connection.
  signal?: AbortSignal,
): Promise<RewriteComparison> {
  const response = await httpClient.post<RewriteComparison>(`/jobs/${jobId}/diff/${localId}/rewrite-check`, proposal, ...(signal ? [{ signal }] : []));
  return response.data;
}
