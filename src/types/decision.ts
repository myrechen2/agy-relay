/** What the model decided this turn. Produced by the contract module (M4), consumed by the codec (M2). */
export interface ModelDecision {
  /** Text for the user; may be empty when calling tools. */
  message: string;
  toolCalls: DecisionToolCall[];
  /** agy's raw `response`, for audit logs. */
  raw: string;
  /** true = the contract failed after retries and we fell back to plain text. */
  degraded: boolean;
}

export interface DecisionToolCall {
  name: string;
  /** JSON-encoded arguments, already validated against the tool's schema. */
  argumentsJson: string;
}
