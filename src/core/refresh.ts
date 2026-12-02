export const AUTO_REFRESH_HOURS = 6;
export const STALE_FETCH_DAYS = 7;
export const FETCH_INTERVAL_MINUTES = 5;
export const RETRY_AFTER_FAILURE_MINUTES = 10;
export const OPEN_WAIT_SECONDS = 45;

export interface RefreshProgress {
  id: string;
  status: "running" | "complete" | "failed" | "cancelled";
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  git: { completedRepositories: number; totalRepositories: number };
  message: string;
}

export function progressSentence(message: string, completed: number, total: number): string {
  return `${message} Git repositories checked ${completed}/${total}.`;
}
