export interface TeamRecoveryView {
  ticket: string;
  total: number;
  completed: number;
  awaitingReview: number;
  uncertain: string[];
  issue?: string;
}
