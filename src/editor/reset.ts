import type { Stitch } from "./stitchSource";
import type { Annotation, Rect } from "./types";

/**
 * The document the editor edits: annotations, the stitched sources and the
 * crop, in one undo history. Resetting hands back an empty document that
 * keeps the stitch settings, so the next paste or capture starts fresh.
 */
export type EditorDoc = { annotations: Annotation[]; stitch: Stitch; crop: Rect | null };

/** Whether anything on the canvas would be lost: marks, sources or a crop. */
export function hasEditorContent(doc: EditorDoc): boolean {
	return doc.annotations.length > 0 || doc.stitch.pieces.length > 0 || doc.crop !== null;
}

/** An empty document that keeps the user's stitch settings. */
export function resetEditorDoc(doc: EditorDoc): EditorDoc {
	return { annotations: [], stitch: { pieces: [], settings: doc.stitch.settings }, crop: null };
}
