/** What the app keeps about the files a prompt changed. See `main/turnFiles.ts`. */

/** A prompt whose files can be looked at and put back. */
export interface TurnCopy {
  id: string
  paneId: string
  /** The project folder the copy covers. */
  root: string
  /** The start of the prompt, or what was undone. */
  prompt: string
  at: number
  /** Null while it is still going, or when nobody said it ended. */
  endedAt: number | null
  /** How many files differ. Null until it ends. */
  files: number | null
  /** This entry is an undo, which can itself be undone. */
  undo?: boolean
  /** Its files were put back. */
  undone?: boolean
}

export interface TurnFile {
  path: string
  /** What the prompt did to it. */
  change: 'added' | 'changed' | 'deleted'
  /** Lines, or null for a file that is not text. */
  added: number | null
  removed: number | null
  /** It has been changed again since, so putting it back loses that too. */
  since?: boolean
  /** Why it cannot be put back. */
  kept?: string
}

export interface TurnDetail {
  files: TurnFile[]
  /** Things to know before pressing the button, in plain words. */
  notes: string[]
}

export type UndoResult = { ok: true; put: number; failed: string[]; undoId: string } | { ok: false; error: string }
