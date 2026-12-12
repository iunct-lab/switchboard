/** The error lines that offer 「調査を頼む」: the Settings release warning, the failed archive, the skipped uplink, and a generic error. */
export type ErrorRow = { kind: "release" | "archive" | "uplink" | "error"; text: string };

/** What the investigation Task gets: the line's text as the person sees it, and the name of the screen it was seen on. */
export function investigateArgs(row: ErrorRow, screen: string): { text: string; screen: string } {
  return { text: row.text, screen };
}

/** What a button remembers after its press: the Task it started, for the text it was pressed on (only the id: the Task itself moves on). */
export type Started = { text: string; taskId: string } | null;

/**
 * What a press does now: open the Task already started for this same text by its id, or start one. A line whose text
 * changed under the same button (another error) starts afresh.
 */
export function investigatePress(started: Started, text: string): { open: string } | "start" {
  return started && started.text === text ? { open: started.taskId } : "start";
}
