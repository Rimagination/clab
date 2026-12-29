/** 绑定用户看到的副本和来源版本，避免用过期的确认处理同名新条目。 */
export interface ExtensionReview {
  itemId: string;
  revision: number;
  sourceHash: string | null;
  locallyModified: boolean;
  previousAgents: string[];
}

export type ExtensionReviewAction = 'keep' | 'remove';
