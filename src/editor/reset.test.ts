import { describe, expect, it } from "vitest";
import type { Rect } from "./types";
import { hasEditorContent, resetEditorDoc, type EditorDoc } from "./reset";

const stitchSettings = { arrangement: "vertical" as const, gap: 12, align: "start" as const };

function doc(partial: Partial<EditorDoc>): EditorDoc {
	return {
		annotations: [],
		stitch: { pieces: [], settings: stitchSettings },
		crop: null,
		...partial,
	};
}

const mark: EditorDoc["annotations"][number] = {
	id: "a1",
	kind: "rect",
	x: 0,
	y: 0,
	w: 10,
	h: 10,
	color: "#FF3B30",
	width: 4,
	fill: "none",
};
const rect = { x: 1, y: 2, w: 3, h: 4 } as Rect;
const piece = { id: "p1", image: {} as HTMLImageElement, scale: 1 };

describe("hasEditorContent", () => {
	it("is false for an empty document", () => {
		expect(hasEditorContent(doc({}))).toBe(false);
	});

	it("sees marks, pieces and crops as content", () => {
		expect(hasEditorContent(doc({ annotations: [mark] }))).toBe(true);
		expect(hasEditorContent(doc({ stitch: { pieces: [piece], settings: stitchSettings } }))).toBe(true);
		expect(hasEditorContent(doc({ crop: rect }))).toBe(true);
	});
});

describe("resetEditorDoc", () => {
	it("returns an empty document that keeps the stitch settings", () => {
		const source = doc({ annotations: [mark], crop: rect });
		const next = resetEditorDoc(source);
		expect(next.annotations).toEqual([]);
		expect(next.stitch.pieces).toEqual([]);
		expect(next.crop).toBeNull();
		expect(next.stitch.settings).toBe(stitchSettings);
		expect(hasEditorContent(next)).toBe(false);
	});
});
