import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
	GRADIENT_PRESETS,
	WALLPAPERS,
	parseBackground,
} from "@/editor/backgrounds";
import { duplicateAnnotation, translateAnnotation } from "@/editor/annotations";
import { sanitizeAnnotations } from "@/editor/annotationPayload";
import { combineCrops, cropAnnotations, normalizeCrop, renderCroppedSource } from "@/editor/crop";
import {
	type StyleSettings,
	type WatermarkSettings,
	computeCompositionLayout,
	normalizeStyleSettings,
} from "@/editor/composition";
import {
	type History,
	createHistory,
	pushHistory,
	redoHistory,
	undoHistory,
} from "@/editor/history";
import {
	loadInspectorOpen,
	loadSavedDefaultStyle,
	loadStylePresets,
	normalizeStylePresets,
	loadStitchSettings,
	loadStyleSettings,
	loadToolStyle,
	saveInspectorOpen,
	saveStylePresets,
	saveDefaultStyle,
	saveStitchSettings,
	saveStyleSettings,
	saveToolStyle,
	type StylePreset,
} from "@/editor/persistence";
import { hasEditorContent, resetEditorDoc, type EditorDoc } from "@/editor/reset";
import {
	DEFAULT_TOOL_STYLE,
	REDACT_STRENGTHS,
	type SizeIndex,
	TOOL_ORDER,
	type ToolStyle,
} from "@/editor/presets";
import { smartRedactions } from "@/editor/smartRedact";
import { type AnnotationRenderEnv, drawAnnotations } from "@/editor/renderAnnotations";
import { drawBackground, renderComposition } from "@/editor/renderComposition";
import { applyStyleToAnnotation, styleFromAnnotation } from "@/editor/styleMapping";
import type { Annotation, AnnotationKind, Rect, Tool } from "@/editor/types";
import { ClipboardPaste, FolderOpen, Images } from "lucide-react";
import { getAssetPath } from "@/lib/assetPath";
import { resolveStyleDefaults } from "@/editor/styleDefaults";
import { type StitchSettings, remapAnnotations } from "@/editor/stitch";
import {
	type SourceImage,
	type Stitch,
	type StitchPiece,
	fitsStitchLimits,
	renderStitchSource,
	sourceSize,
	stitchPlacement,
} from "@/editor/stitchSource";
import { measureTextAnnotation } from "@/editor/textLayout";
import { calculateCanvasBackingSize } from "@/lib/canvasBacking";
import { decodeImageData } from "@/lib/decodeImage";
import { useCopyCloses } from "@/lib/editorPrefs";
import { type MessageKey, t } from "@/lib/i18n";
import { type KeymapCommand, commandFor, useKeymap } from "@/lib/keymap";
import { SUPPORTS_OCR, isModKey } from "@/lib/platform";
import { createPngBlob } from "@/lib/pngBytes";
import { MAX_CAPTURE_PNG_BYTES, MAX_PNG_DIMENSION, MAX_PNG_PIXELS } from "@/lib/imageLimits";
import { TextExtractionPanel } from "../screenshot/TextExtractionPanel";
import { ContextBar } from "./ContextBar";
import { Inspector } from "./Inspector";
import { StitchPanel } from "./StitchPanel";
import { type EditingText, type StageHandle, STAGE_TOP_MARGIN, Stage } from "./Stage";
import { Toast, type ToastState } from "./Toast";
import { type StyleBarMode, Toolbar } from "./Toolbar";

const MAX_PIN_DIMENSION = 3072;
const MAX_PIN_PIXELS = 6_000_000;
/**
 * Chromium will not draw a canvas past 32,767 pixels a side or about 268
 * million pixels, and a canvas that large takes over a gigabyte. A bigger
 * export, e.g. a long scrolling capture at 1:1, is scaled down to fit.
 */
const MAX_EXPORT_DIMENSION = 32_000;
const MAX_EXPORT_PIXELS = 120_000_000;
const TOAST_DURATION_MS = 2000;

const noop = () => {};
/** The widest style bar (text with a selection), measured to place the real one. */
const styleBarProbes = {
	full: (
		<ContextBar
			kind="text"
			style={DEFAULT_TOOL_STYLE}
			onChange={noop}
			hasSelection
			onDelete={noop}
			onDuplicate={noop}
			variant="inline"
			measureOnly
		/>
	),
	compact: (
		<ContextBar
			kind="text"
			style={DEFAULT_TOOL_STYLE}
			onChange={noop}
			hasSelection
			onDelete={noop}
			onDuplicate={noop}
			variant="inline"
			compactColors
			measureOnly
		/>
	),
};

const NON_TEXT_INPUT_TYPES = new Set(["range", "color", "checkbox", "radio", "button", "submit"]);

/** True only for fields that take typed text, so sliders keep shortcuts working. */
function isEditableTarget(target: EventTarget | null) {
	if (!(target instanceof HTMLElement)) return false;
	if (target instanceof HTMLInputElement) return !NON_TEXT_INPUT_TYPES.has(target.type);
	return (
		target.isContentEditable ||
		target instanceof HTMLTextAreaElement ||
		target instanceof HTMLSelectElement
	);
}

function fileName(path?: string) {
	if (!path) return undefined;
	return path.split(/[\\/]/).pop() || path;
}

async function canvasToPng(canvas: HTMLCanvasElement) {
	try {
		const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
		return blob ? await blob.arrayBuffer() : null;
	} finally {
		canvas.width = 0;
		canvas.height = 0;
	}
}

function thumbnailFrom(render: (ctx: CanvasRenderingContext2D, size: number) => void) {
	const size = 72;
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const context = canvas.getContext("2d");
	if (!context) return "";
	render(context, size);
	const url = canvas.toDataURL("image/png");
	canvas.width = 0;
	return url;
}

function mergeEditing(annotations: Annotation[], editing: EditingText | null) {
	if (!editing || !editing.annotation.text.trim()) return annotations;
	if (editing.isNew) return [...annotations, editing.annotation];
	return annotations.map((item) => (item.id === editing.annotation.id ? editing.annotation : item));
}

let pieceCounter = 0;
function createPieceId() {
	pieceCounter += 1;
	return `piece-${Date.now().toString(36)}-${pieceCounter}`;
}

function createDoc(pieces: StitchPiece[] = [], annotations: Annotation[] = []): EditorDoc {
	return { annotations, stitch: { pieces, settings: loadStitchSettings() }, crop: null };
}

async function sourceToPngBlob(
	source: SourceImage,
	fallback: Blob | null,
	redactions: readonly Annotation[] = [],
) {
	if (redactions.length === 0) {
		if (source instanceof HTMLImageElement && fallback) return fallback;
		if (source instanceof HTMLCanvasElement) {
			return new Promise<Blob | null>((resolve) => source.toBlob(resolve, "image/png"));
		}
	}
	const canvas = document.createElement("canvas");
	const { width, height } = sourceSize(source);
	canvas.width = width;
	canvas.height = height;
	const context = canvas.getContext("2d");
	if (!context) return null;
	const scratch = document.createElement("canvas");
	try {
		context.drawImage(source, 0, 0);
		drawAnnotations(context, redactions, {
			source, sourceWidth: width, sourceHeight: height, pixelScale: 1, scratch: () => scratch,
		});
		return await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
	} finally {
		canvas.width = 0;
		canvas.height = 0;
		scratch.width = 0;
		scratch.height = 0;
	}
}

export function Editor() {
	const [unit, setUnit] = useState(1);
	const [settings, setSettings] = useState<StyleSettings>(loadStyleSettings);
	const [savedDefault, setSavedDefault] = useState<StyleSettings | null>(loadSavedDefaultStyle);
	const [stylePresets, setStylePresets] = useState<StylePreset[]>(loadStylePresets);
	const [toolStyle, setToolStyle] = useState<ToolStyle>(loadToolStyle);
	const [tool, setToolState] = useState<Tool>("select");
	const keymap = useKeymap();
	const [inspectorOpen, setInspectorOpen] = useState(loadInspectorOpen);
	const [history, setHistory] = useState<History<EditorDoc>>(() => createHistory(createDoc()));
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [editing, setEditing] = useState<EditingText | null>(null);
	const [ocrOpen, setOcrOpen] = useState(false);
	const [cropActive, setCropActive] = useState(false);
	const [cropDraft, setCropDraft] = useState<Rect | null>(null);
	const stageRef = useRef<StageHandle>(null);
	const [toast, setToast] = useState<ToastState | null>(null);
	const [wallpaper, setWallpaper] = useState<HTMLImageElement | null>(null);
	const [wallpaperThumbs, setWallpaperThumbs] = useState<Record<string, string>>({});

	const doc = history.present;
	const annotations = doc.annotations;
	const stitch = doc.stitch;
	const docRef = useRef(doc);
	docRef.current = doc;
	/** One capture as is, or several stitched into a canvas. */
	const uncroppedImage = useMemo(() => renderStitchSource(stitch, unit), [stitch, unit]);
	const image = useMemo(() => renderCroppedSource(uncroppedImage, doc.crop), [uncroppedImage, doc.crop]);
	const imageSize = useMemo(() => (image ? sourceSize(image) : null), [image]);
	const sessionIdRef = useRef<number | null>(null);
	const sourceBlobRef = useRef<Blob | null>(null);
	const sourceImageRef = useRef<SourceImage | null>(null);
	const editingRef = useRef<EditingText | null>(null);
	editingRef.current = editing;
	const annotationsRef = useRef(annotations);
	annotationsRef.current = annotations;
	const exportBusyRef = useRef(false);
	/** Copying closes the editor unless that is turned off in Settings. */
	const copyCloses = useCopyCloses();
	const imageRef = useRef(image);
	imageRef.current = image;
	const [smartRedacting, setSmartRedacting] = useState(false);
	const smartRedactingRef = useRef(false);
	const toastTimerRef = useRef<number | null>(null);
	const wallpaperCacheRef = useRef(new Map<string, Promise<HTMLImageElement>>());
	const wallpaperRequestRef = useRef<Promise<HTMLImageElement | null>>(Promise.resolve(null));
	const exportScratchRef = useRef<HTMLCanvasElement | null>(null);
	/** The scale of the last export; below 1 when it had to be shrunk to fit. */
	const exportScaleRef = useRef(1);

	// ── Session ───────────────────────────────────────────────────────────────
	useEffect(() => {
		let cancelled = false;
		const load = async (sessionId: number) => {
			if (sessionIdRef.current === sessionId) return;
			sessionIdRef.current = sessionId;
			try {
				const payload = await window.electronAPI.getPreviewSession(sessionId);
				if (cancelled) return;
				if (!payload.success || !payload.imageBytes) {
					window.close();
					return;
				}
				const blob = createPngBlob(payload.imageBytes);
				const url = URL.createObjectURL(blob);
				const decoded = await decodeImageData(url);
				if (cancelled) return;
				sourceBlobRef.current = blob;
				sourceImageRef.current = decoded;
				editingRef.current = null;
				setEditing(null);
				setSelectedId(null);
				stageRef.current?.stopPanning();
				setCropActive(false);
				setCropDraft(null);
				// A warm window may have loaded long before this capture; pick up
				// preferences changed in other editor windows since then.
				setSettings(loadStyleSettings());
				setSavedDefault(loadSavedDefaultStyle());
				setToolStyle(loadToolStyle());
				setToolState("select");
				setInspectorOpen(loadInspectorOpen());
				setOcrOpen(payload.openOcr === true);
				const scaleFactor = Number(payload.scaleFactor);
				setUnit(Number.isFinite(scaleFactor) ? Math.min(4, Math.max(1, scaleFactor)) : 1);
				// Marks drawn in the capture overlay arrive cropped, ready to edit.
				const incoming = sanitizeAnnotations(payload.annotations);
				setHistory(createHistory(createDoc([{ id: createPieceId(), image: decoded, scale: 1 }], incoming)));
			} catch (error) {
				console.error("QuickShot editor failed to load the capture", error);
				if (!cancelled) window.close();
			}
		};

		const querySession = Number(new URLSearchParams(window.location.search).get("sessionId"));
		if (Number.isInteger(querySession) && querySession > 0) void load(querySession);
		const unsubscribe = window.electronAPI.onPreviewSession?.((sessionId) => void load(sessionId));
		window.electronAPI
			.getPendingPreviewSession?.()
			?.then((result) => {
				if (!cancelled && result.success) void load(result.sessionId);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, []);

	// Reveal the window once the first composed frame has been painted. Only
	// once per session: stitching changes the image, but the window is open.
	const readySessionRef = useRef<number | null>(null);
	useEffect(() => {
		if (!image) return;
		const sessionId = sessionIdRef.current;
		if (sessionId === null || readySessionRef.current === sessionId) return;
		let sent = false;
		const signal = () => {
			if (sent) return;
			sent = true;
			readySessionRef.current = sessionId;
			void window.electronAPI
				.previewSessionReady(sessionId)
				.then((result) => {
					if (!result.success) window.close();
				})
				.catch(() => window.close());
		};
		let second = 0;
		const first = requestAnimationFrame(() => {
			second = requestAnimationFrame(signal);
		});
		// Hidden windows may not run animation frames, so never wait on them alone.
		const fallback = window.setTimeout(signal, 160);
		return () => {
			cancelAnimationFrame(first);
			cancelAnimationFrame(second);
			window.clearTimeout(fallback);
		};
	}, [image]);

	// ── Preferences ───────────────────────────────────────────────────────────
	useEffect(() => saveStyleSettings(settings), [settings]);
	useEffect(() => saveToolStyle(toolStyle), [toolStyle]);
	useEffect(() => saveInspectorOpen(inspectorOpen), [inspectorOpen]);

	useEffect(
		() => () => {
			if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
		},
		[],
	);

	// ── Backgrounds ───────────────────────────────────────────────────────────
	useEffect(() => {
		let cancelled = false;
		void Promise.allSettled(
			WALLPAPERS.map(async (item) => [item.value, await getAssetPath(item.thumbnail)] as const),
		).then((results) => {
			const entries = results.flatMap((result) => result.status === "fulfilled" ? [result.value] : []);
			if (!cancelled) setWallpaperThumbs(Object.fromEntries(entries));
		});
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => {
		const spec = parseBackground(settings.background);
		if (spec.kind !== "wallpaper") {
			wallpaperRequestRef.current = Promise.resolve(null);
			setWallpaper(null);
			return;
		}
		let cancelled = false;
		const cache = wallpaperCacheRef.current;
		let promise = cache.get(spec.asset.value);
		if (!promise) {
			promise = getAssetPath(spec.asset.value, { cache: false }).then(decodeImageData);
			promise.catch(() => cache.delete(spec.asset.value));
			cache.set(spec.asset.value, promise);
		}
		const request = promise.catch(() => null);
		wallpaperRequestRef.current = request;
		void request.then((decoded) => {
			if (!cancelled) setWallpaper(decoded);
		});
		return () => {
			cancelled = true;
		};
	}, [settings.background]);

	const gradientThumbs = useMemo(
		() =>
			Object.fromEntries(
				GRADIENT_PRESETS.map((preset) => [
					preset.id,
					thumbnailFrom((ctx, size) =>
						drawBackground(ctx, { kind: "gradient", preset }, size, size, {}, 1),
					),
				]),
			),
		[],
	);

	const blurThumb = useMemo(
		() =>
			image
				? thumbnailFrom((ctx, size) => drawBackground(ctx, { kind: "blur" }, size, size, { image }, 1))
				: "",
		[image],
	);

	const layout = useMemo(
		() =>
			imageSize ? computeCompositionLayout(imageSize.width, imageSize.height, unit, settings) : null,
		[imageSize, settings, unit],
	);

	// ── Annotation state ──────────────────────────────────────────────────────
	const commit = useCallback((next: Annotation[], options?: { coalesceKey?: string }) => {
		setHistory((current) =>
			next === current.present.annotations
				? current
				: pushHistory(current, { ...current.present, annotations: next }, options),
		);
	}, []);

	useEffect(() => {
		if (selectedId && !annotations.some((item) => item.id === selectedId)) setSelectedId(null);
	}, [annotations, selectedId]);

	const finishText = useCallback(() => {
		const current = editingRef.current;
		if (!current) return;
		editingRef.current = null;
		setEditing(null);
		const list = annotationsRef.current;
		const { annotation, isNew } = current;
		if (!annotation.text.trim()) {
			if (!isNew) commit(list.filter((item) => item.id !== annotation.id));
			setSelectedId(null);
			return;
		}
		if (isNew) {
			commit([...list, annotation]);
		} else {
			const previous = list.find((item) => item.id === annotation.id);
			if (previous !== annotation) {
				commit(list.map((item) => (item.id === annotation.id ? annotation : item)));
			}
		}
		setSelectedId(annotation.id);
	}, [commit]);

	const beginText = useCallback(
		(annotation: Annotation, isNew: boolean) => {
			if (annotation.kind !== "text") return;
			finishText();
			setSelectedId(isNew ? null : annotation.id);
			setEditing({ annotation, isNew });
		},
		[finishText],
	);

	const setTool = useCallback(
		(next: Tool) => {
			finishText();
			stageRef.current?.stopPanning();
			setCropActive(false);
			setCropDraft(null);
			setToolState(next);
			if (next !== "select") setSelectedId(null);
		},
		[finishText],
	);

	const selected = useMemo(
		() => annotations.find((item) => item.id === selectedId) ?? null,
		[annotations, selectedId],
	);

	const contextKind: AnnotationKind | null = editing
		? "text"
		: selected?.kind ?? (tool !== "select" ? tool : null);

	const [styleBarMode, setStyleBarMode] = useState<StyleBarMode>("full");

	const effectiveStyle = useMemo(() => {
		if (editing) return styleFromAnnotation(editing.annotation, toolStyle, unit);
		if (selected) return styleFromAnnotation(selected, toolStyle, unit);
		return toolStyle;
	}, [editing, selected, toolStyle, unit]);

	const applyStyle = useCallback(
		(patch: Partial<ToolStyle>) => {
			setToolStyle((current) => ({ ...current, ...patch }));
			const current = editingRef.current;
			if (current) {
				const annotation = applyStyleToAnnotation(current.annotation, patch, effectiveStyle, unit);
				if (annotation.kind === "text") setEditing({ ...current, annotation });
				return;
			}
			if (!selected) return;
			const next = applyStyleToAnnotation(selected, patch, effectiveStyle, unit);
			commit(
				annotationsRef.current.map((item) => (item.id === next.id ? next : item)),
				{ coalesceKey: `style:${next.id}` },
			);
		},
		[commit, effectiveStyle, selected, unit],
	);

	const deleteSelected = useCallback(() => {
		if (!selectedId) return;
		commit(annotationsRef.current.filter((item) => item.id !== selectedId));
		setSelectedId(null);
	}, [commit, selectedId]);

	const duplicateSelected = useCallback(() => {
		if (!selected) return;
		const copy = duplicateAnnotation(selected, 16 * unit, annotationsRef.current);
		commit([...annotationsRef.current, copy]);
		setSelectedId(copy.id);
	}, [commit, selected, unit]);

	const undo = useCallback(() => {
		finishText();
		setHistory(undoHistory);
	}, [finishText]);

	const redo = useCallback(() => {
		finishText();
		setHistory(redoHistory);
	}, [finishText]);

	const cancelCrop = useCallback(() => {
		setCropActive(false);
		setCropDraft(null);
	}, []);

	const toggleCrop = useCallback(() => {
		if (!image) return;
		finishText();
		setSelectedId(null);
		setOcrOpen(false);
		setCropDraft(null);
		setCropActive((active) => !active);
	}, [finishText, image]);

	const applyCrop = useCallback(() => {
		if (!imageSize || !cropDraft) return;
		const crop = normalizeCrop(cropDraft, imageSize);
		if (!crop) return;
		if (crop.x !== 0 || crop.y !== 0 || crop.w !== imageSize.width || crop.h !== imageSize.height) {
			setHistory((current) => {
				const next: EditorDoc = {
					...current.present,
					crop: combineCrops(current.present.crop, crop),
					annotations: cropAnnotations(current.present.annotations, crop, measureTextAnnotation),
				};
				docRef.current = next;
				return pushHistory(current, next);
			});
		}
		cancelCrop();
	}, [cancelCrop, cropDraft, imageSize]);

	// ── Settings ──────────────────────────────────────────────────────────────
	const updateSettings = useCallback((patch: Partial<StyleSettings>) => {
		setSettings((current) => normalizeStyleSettings({ ...current, ...patch }));
	}, []);

	const updateWatermark = useCallback((patch: Partial<WatermarkSettings>) => {
		setSettings((current) =>
			normalizeStyleSettings({ ...current, watermark: { ...current.watermark, ...patch } }),
		);
	}, []);

	// ── Export ────────────────────────────────────────────────────────────────
	const showToast = useCallback((tone: ToastState["tone"], title: string, detail?: string) => {
		if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
		setToast({ id: Date.now(), tone, title, detail });
		toastTimerRef.current = window.setTimeout(() => {
			setToast(null);
			toastTimerRef.current = null;
		}, TOAST_DURATION_MS);
	}, []);

	// ── Default style ─────────────────────────────────────────────────────────
	const styleDefaults = useMemo(
		() => resolveStyleDefaults(settings, savedDefault),
		[settings, savedDefault],
	);

	const saveAsDefaultStyle = useCallback(() => {
		saveDefaultStyle(settings);
		setSavedDefault(settings);
		showToast("success", t("toast.defaultSaved"), t("toast.defaultSavedDetail"));
	}, [settings, showToast]);

	const restoreDefaultStyle = useCallback(() => {
		const { restoreTo, restoreTarget } = styleDefaults;
		if (!restoreTo) return;
		setSettings(restoreTo);
		showToast(
			"success",
			restoreTarget === "builtIn" ? t("toast.builtInRestored") : t("toast.defaultRestored"),
		);
	}, [showToast, styleDefaults]);

	const updateStylePresets = useCallback((next: StylePreset[]) => {
		const normalized = normalizeStylePresets(next);
		setStylePresets(normalized);
		saveStylePresets(normalized);
	}, []);

	const createStylePreset = useCallback((inputName: string) => {
		const name = inputName.trim().replace(/\s+/g, " ").slice(0, 32);
		if (!name) return;
		const preset: StylePreset = {
			id: `preset-${crypto.randomUUID()}`,
			name,
			settings,
		};
		updateStylePresets([...stylePresets, preset]);
		showToast("success", t("toast.presetSaved"), name);
	}, [settings, showToast, stylePresets, updateStylePresets]);

	const applyStylePreset = useCallback((preset: StylePreset) => {
		setSettings(preset.settings);
		showToast("success", t("toast.presetApplied"), preset.name);
	}, [showToast]);

	const renameStylePreset = useCallback((preset: StylePreset, inputName: string) => {
		const name = inputName.trim().replace(/\s+/g, " ").slice(0, 32);
		if (!name || name === preset.name) return;
		updateStylePresets(stylePresets.map((item) => item.id === preset.id ? { ...item, name } : item));
	}, [stylePresets, updateStylePresets]);

	const deleteStylePreset = useCallback((preset: StylePreset) => {
		if (!window.confirm(t("inspector.presetDeleteConfirm", { name: preset.name }))) return;
		updateStylePresets(stylePresets.filter((item) => item.id !== preset.id));
	}, [stylePresets, updateStylePresets]);

	const renderPng = useCallback(
		async (purpose: "export" | "pin") => {
			if (!image || !layout) return null;
			const list = mergeEditing(annotationsRef.current, editingRef.current);
			finishText();
			const wallpaperImage = await wallpaperRequestRef.current;
			let scale = 1;
			if (purpose === "pin") {
				const backing = calculateCanvasBackingSize(
					layout.width,
					layout.height,
					1,
					MAX_PIN_DIMENSION,
					MAX_PIN_PIXELS,
				);
				if (backing) scale = backing.width / layout.width;
			} else {
				scale = Math.min(
					1,
					MAX_EXPORT_DIMENSION / layout.width,
					MAX_EXPORT_DIMENSION / layout.height,
					Math.sqrt(MAX_EXPORT_PIXELS / (layout.width * layout.height)),
				);
				exportScaleRef.current = scale;
			}
			const canvas = document.createElement("canvas");
			canvas.width = Math.max(1, Math.round(layout.width * scale));
			canvas.height = Math.max(1, Math.round(layout.height * scale));
			const context = canvas.getContext("2d");
			if (!context) return null;
			context.setTransform(scale, 0, 0, scale, 0, 0);
			if (!exportScratchRef.current) exportScratchRef.current = document.createElement("canvas");
			const scratch = exportScratchRef.current;
			const { width: sourceWidth, height: sourceHeight } = sourceSize(image);
			const env: AnnotationRenderEnv = {
				source: image,
				sourceWidth,
				sourceHeight,
				pixelScale: scale,
				scratch: () => scratch,
			};
			renderComposition(context, {
				layout,
				settings,
				sources: { image, wallpaper: wallpaperImage },
				pixelScale: scale,
				drawOverImage: (ctx) => drawAnnotations(ctx, list, env),
			});
			try {
				return await canvasToPng(canvas);
			} finally {
				scratch.width = 1;
				scratch.height = 1;
			}
		},
		[finishText, image, layout, settings],
	);

	/** Says how far an export was shrunk, if it was. */
	const scaledNote = useCallback(
		() =>
			exportScaleRef.current < 1
				? t("toast.scaledDown", { percent: Math.max(1, Math.floor(exportScaleRef.current * 100)) })
				: null,
		[],
	);

	const runExport = useCallback(
		async (task: () => Promise<void>) => {
			if (exportBusyRef.current || !image) return;
			exportBusyRef.current = true;
			try {
				await task();
			} catch (error) {
				showToast("error", t("toast.renderFailed"), error instanceof Error ? error.message : undefined);
			} finally {
				exportBusyRef.current = false;
			}
		},
		[image, showToast],
	);

	const copyImage = useCallback(
		(closeAfter = false) =>
			runExport(async () => {
				const png = await renderPng("export");
				if (!png) {
					showToast("error", t("toast.copyFailed"), t("toast.renderFailed"));
					return;
				}
				const result = await window.electronAPI.copyToClipboard(new Uint8Array(png));
				if (!result.success) {
					showToast("error", t("toast.copyFailed"), result.error || t("toast.retry"));
					return;
				}
				if (closeAfter) {
					window.close();
					return;
				}
				showToast("success", t("toast.copied"), scaledNote() ?? t("toast.copiedDetail"));
			}),
		[renderPng, runExport, scaledNote, showToast],
	);

	const quickSave = useCallback(
		() =>
			runExport(async () => {
				const png = await renderPng("export");
				if (!png) {
					showToast("error", t("toast.saveFailed"), t("toast.renderFailed"));
					return;
				}
				const result = await window.electronAPI.quickSaveScreenshotFinal(png);
				if (result.success) showToast("success", t("toast.saved"), scaledNote() ?? fileName(result.path));
				else showToast("error", t("toast.saveFailed"), result.error || t("toast.retry"));
			}),
		[renderPng, runExport, scaledNote, showToast],
	);

	const saveAs = useCallback(
		() =>
			runExport(async () => {
				const png = await renderPng("export");
				if (!png) {
					showToast("error", t("toast.saveFailed"), t("toast.renderFailed"));
					return;
				}
				const result = await window.electronAPI.saveScreenshotFinal(png);
				if (result.success) showToast("success", t("toast.saved"), scaledNote() ?? fileName(result.path));
				else if (!result.canceled) showToast("error", t("toast.saveFailed"), result.error || t("toast.retry"));
			}),
		[renderPng, runExport, scaledNote, showToast],
	);

	const pin = useCallback(
		() =>
			runExport(async () => {
				const png = await renderPng("pin");
				if (!png) {
					showToast("error", t("toast.pinFailed"), t("toast.renderFailed"));
					return;
				}
				const result = await window.electronAPI.pinScreenshot(new Uint8Array(png));
				if (result.success) showToast("success", t("toast.pinned"), t("toast.pinnedDetail"));
				else showToast("error", t("toast.pinFailed"), result.error);
			}),
		[renderPng, runExport, showToast],
	);

	const extractText = useCallback(async () => {
		if (!image) throw new Error(t("ocr.notReady"));
		const redactions = annotationsRef.current.filter((mark) => mark.kind === "redact");
		const sourceBlob = image === sourceImageRef.current ? sourceBlobRef.current : null;
		const blob = await sourceToPngBlob(image, sourceBlob, redactions);
		if (!blob) throw new Error(t("ocr.notReady"));
		const result = await window.electronAPI.extractText(await blob.arrayBuffer());
		if (!result.success) throw new Error(result.error);
		return { text: result.text, lineCount: result.lineCount };
	}, [image]);

	const copyText = useCallback(async (text: string) => {
		const result = await window.electronAPI.copyTextToClipboard(text);
		if (!result.success) throw new Error(result.error || t("ocr.copyFailedLive"));
	}, []);

	// ── Smart redaction ───────────────────────────────────────────────────────
	/** Recognizes the capture's text and covers names, addresses and keys in it. */
	const smartRedact = useCallback(async () => {
		const source = image;
		if (!SUPPORTS_OCR || !source || smartRedactingRef.current) return;
		smartRedactingRef.current = true;
		setSmartRedacting(true);
		// The redact tool's style bar shows the progress.
		if (tool !== "redact" && selected?.kind !== "redact") setTool("redact");
		try {
			const blob = await sourceToPngBlob(source, source === sourceImageRef.current ? sourceBlobRef.current : null);
			if (!blob) throw new Error(t("ocr.notReady"));
			const result = await window.electronAPI.findSensitiveRegions(await blob.arrayBuffer());
			// A stitch changed the picture meanwhile, so the regions no longer line up.
			if (imageRef.current !== source) return;
			if (!result.success) {
				showToast("error", t("redact.failed"), result.error);
				return;
			}
			const strength = REDACT_STRENGTHS[toolStyle.redactMode][toolStyle.strokeSize] * unit;
			const added = smartRedactions(result.regions, annotationsRef.current, toolStyle.redactMode, strength);
			if (added.length === 0) {
				if (result.regions.length) showToast("success", t("redact.covered"));
				else showToast("success", t("redact.none"), t("redact.noneDetail"));
				return;
			}
			commit([...annotationsRef.current, ...added]);
			showToast(
				"success",
				t("redact.done", { count: added.length }),
				result.kinds.map((kind) => t(`redact.kind.${kind}` as MessageKey)).join(t("redact.kindSeparator")),
			);
		} catch (error) {
			showToast("error", t("redact.failed"), error instanceof Error ? error.message : undefined);
		} finally {
			smartRedactingRef.current = false;
			setSmartRedacting(false);
		}
	}, [commit, image, selected, setTool, showToast, tool, toolStyle, unit]);

	const toggleOcr = useCallback(() => setOcrOpen((open) => !open), []);
	const closeOcr = useCallback(() => setOcrOpen(false), []);
	const toggleInspector = useCallback(() => setInspectorOpen((open) => !open), []);

	// ── Stitching ─────────────────────────────────────────────────────────────
	// A later stitch starts with the visible crop. Earlier sources and crop bounds
	// are retained by history, so undo still restores the complete picture.
	const editableStitch = useMemo<Stitch>(() => doc.crop && image
		? { ...stitch, pieces: [{ id: `crop-${stitch.pieces[0]?.id}`, image, scale: 1 }] }
		: stitch, [doc.crop, image, stitch]);
	const editableStitchRef = useRef(editableStitch);
	editableStitchRef.current = editableStitch;

	/** Applies a new stitch, moving each annotation along with its capture. */
	const commitStitch = useCallback(
		(next: Stitch, options?: { coalesceKey?: string }) => {
			const current = docRef.current;
			const before = stitchPlacement(editableStitchRef.current, unit);
			const after = stitchPlacement(next, unit);
			if (!fitsStitchLimits(after)) {
				showToast("error", t("stitch.tooLarge"), t("stitch.tooLargeDetail"));
				return false;
			}
			const remapped = remapAnnotations(current.annotations, before, after, measureTextAnnotation);
			const nextDoc: EditorDoc = { annotations: remapped, stitch: next, crop: null };
			docRef.current = nextDoc;
			editableStitchRef.current = next;
			setHistory((history) => pushHistory(history, nextDoc, options));
			saveStitchSettings(next.settings);
			return true;
		},
		[showToast, unit],
	);

	/** Appends a capture; `pieceUnit` is its scale factor, so mixed displays match. */
	const addPiece = useCallback(
		(pieceImage: HTMLImageElement, pieceUnit: number) => {
			finishText();
			cancelCrop();
			const current = editableStitchRef.current;
			const scale = pieceUnit > 0 ? unit / pieceUnit : 1;
			if (commitStitch({ ...current, pieces: [...current.pieces, { id: createPieceId(), image: pieceImage, scale }] })) {
				setSelectedId(null);
				// The stitch controls live in the style panel.
				setInspectorOpen(true);
			}
		},
		[cancelCrop, commitStitch, finishText, unit],
	);

	// Picker, clipboard and drag-and-drop all import through the renderer.
	const fileInputRef = useRef<HTMLInputElement>(null);
	const importingRef = useRef(false);
	const pasteTimerRef = useRef<number | null>(null);
	const importGenerationRef = useRef(0);
	const clearPasteRequest = useCallback(() => {
		if (pasteTimerRef.current === null) return false;
		window.clearTimeout(pasteTimerRef.current);
		pasteTimerRef.current = null;
		return true;
	}, []);

	const addImportedFiles = useCallback(async (files: File[], failure: MessageKey) => {
		if (importingRef.current) return;
		importingRef.current = true;
		const sessionId = sessionIdRef.current;
		const generation = importGenerationRef.current;
		try {
			for (const file of files) {
				if (file.size === 0) {
					showToast("error", t(failure), t("toast.importUnreadable"));
					continue;
				}
				if (file.size > MAX_CAPTURE_PNG_BYTES) {
					showToast("error", t(failure), t("toast.importUnsupported"));
					continue;
				}
				const url = URL.createObjectURL(file);
				try {
					const decoded = await decodeImageData(url);
					if (sessionIdRef.current !== sessionId || importGenerationRef.current !== generation) return;
					const { naturalWidth: width, naturalHeight: height } = decoded;
					if (width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION || width * height > MAX_PNG_PIXELS) {
						showToast("error", t(failure), t("toast.importUnsupported"));
						continue;
					}
					addPiece(decoded, unit);
				} catch {
					showToast("error", t(failure), t("toast.importUnreadable"));
				} finally {
					URL.revokeObjectURL(url);
				}
			}
		} finally {
			importingRef.current = false;
		}
	}, [addPiece, showToast, unit]);

	const pasteFromClipboard = useCallback(() => {
		if (importingRef.current || pasteTimerRef.current !== null) return;
		finishText();
		if (isEditableTarget(document.activeElement)) (document.activeElement as HTMLElement).blur();
		const fail = (detail: MessageKey) => {
			if (clearPasteRequest()) showToast("error", t("toast.pasteFailed"), t(detail));
		};
		pasteTimerRef.current = window.setTimeout(() => fail("toast.importClipboardEmpty"), 1500);
		void window.electronAPI.pasteEditorImage().then((result) => {
			if (!result.success) fail("toast.retry");
		}).catch(() => fail("toast.retry"));
	}, [clearPasteRequest, finishText, showToast]);

	const importFromFile = useCallback(() => fileInputRef.current?.click(), []);

	// ── Reset ─────────────────────────────────────────────────────────────────
	// One click empties the document and returns to the empty editor. The reset
	// joins the undo history, so ⌘Z brings everything back; the confirmation
	// dialog only guards the click, not the undo.
	const [confirmResetOpen, setConfirmResetOpen] = useState(false);

	const resetDocument = useCallback(() => {
		importGenerationRef.current += 1;
		clearPasteRequest();
		finishText();
		cancelCrop();
		setSelectedId(null);
		setOcrOpen(false);
		const nextDoc = resetEditorDoc(docRef.current);
		docRef.current = nextDoc;
		editableStitchRef.current = nextDoc.stitch;
		setHistory((history) => pushHistory(history, nextDoc));
	}, [cancelCrop, clearPasteRequest, finishText]);

	const requestReset = useCallback(() => {
		if (hasEditorContent(docRef.current)) setConfirmResetOpen(true);
		else resetDocument();
	}, [resetDocument]);

	const confirmReset = useCallback(() => {
		setConfirmResetOpen(false);
		resetDocument();
	}, [resetDocument]);

	const movePiece = useCallback(
		(id: string, delta: -1 | 1) => {
			const current = editableStitchRef.current;
			const index = current.pieces.findIndex((piece) => piece.id === id);
			const target = index + delta;
			if (index < 0 || target < 0 || target >= current.pieces.length) return;
			const pieces = [...current.pieces];
			[pieces[index], pieces[target]] = [pieces[target], pieces[index]];
			commitStitch({ ...current, pieces });
		},
		[commitStitch],
	);

	const removePiece = useCallback(
		(id: string) => {
			const current = editableStitchRef.current;
			if (current.pieces.length <= 1) return;
			finishText();
			setSelectedId(null);
			commitStitch({ ...current, pieces: current.pieces.filter((piece) => piece.id !== id) });
		},
		[commitStitch, finishText],
	);

	const updateStitchSettings = useCallback(
		(patch: Partial<StitchSettings>) => {
			const current = editableStitchRef.current;
			commitStitch(
				{ ...current, settings: { ...current.settings, ...patch } },
				{ coalesceKey: "gap" in patch ? "stitch-gap" : undefined },
			);
		},
		[commitStitch],
	);

	/** Hides the editor, takes one more capture, and appends it here. */
	const captureForStitch = useCallback(async () => {
		finishText();
		cancelCrop();
		const result = await window.electronAPI.captureForStitch?.();
		if (result && !result.success) showToast("error", t("stitch.failed"), t("toast.retry"));
	}, [cancelCrop, finishText, showToast]);

	useEffect(() => {
		const unsubscribe = window.electronAPI.onStitchPiece?.((payload) => {
			void (async () => {
				try {
					const url = URL.createObjectURL(createPngBlob(payload.imageBytes));
					const decoded = await decodeImageData(url);
					const scaleFactor = Number(payload.scaleFactor);
					addPiece(decoded, Number.isFinite(scaleFactor) && scaleFactor > 0 ? scaleFactor : unit);
				} catch (error) {
					console.error("QuickShot could not add the capture", error);
					showToast("error", t("stitch.failed"), t("toast.retry"));
				}
			})();
		});
		return () => unsubscribe?.();
	}, [addPiece, showToast, unit]);

	// Install the listener before painting a fresh editor so its first native
	// paste can load a clipboard image when opened from the tray.
	useLayoutEffect(() => {
		const imageFiles = (list: FileList | undefined | null) =>
			[...(list ?? [])].filter((file) => file.type.startsWith("image/"));
		const handlePaste = (event: ClipboardEvent) => {
			if (isEditableTarget(event.target) || editingRef.current) return;
			const requested = clearPasteRequest();
			let files = imageFiles(event.clipboardData?.files);
			if (files.length === 0) {
				files = [...(event.clipboardData?.items ?? [])]
					.filter((item) => item.kind === "file" && item.type.startsWith("image/"))
					.map((item) => item.getAsFile())
					.filter((file): file is File => file !== null);
			}
			event.preventDefault();
			if (files.length > 0) void addImportedFiles(files, "toast.pasteFailed");
			else if (requested) showToast("error", t("toast.pasteFailed"), t("toast.importClipboardEmpty"));
		};
		const handleDragOver = (event: DragEvent) => {
			if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
		};
		const handleDrop = (event: DragEvent) => {
			event.preventDefault();
			const files = imageFiles(event.dataTransfer?.files);
			if (files.length > 0) void addImportedFiles(files, "toast.importFailed");
		};
		window.addEventListener("paste", handlePaste);
		window.addEventListener("dragover", handleDragOver);
		window.addEventListener("drop", handleDrop);
		return () => {
			window.removeEventListener("paste", handlePaste);
			window.removeEventListener("dragover", handleDragOver);
			window.removeEventListener("drop", handleDrop);
		};
	}, [addImportedFiles, clearPasteRequest, showToast]);

	useEffect(() => () => {
		clearPasteRequest();
		importGenerationRef.current += 1;
	}, [clearPasteRequest]);

	// ── Keyboard ──────────────────────────────────────────────────────────────
	useEffect(() => {
		const handleKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.isComposing) return;
			const mod = isModKey(event);
			const key = event.key.toLowerCase();

			if (event.key === "Escape") {
				if (isEditableTarget(event.target)) {
					(event.target as HTMLElement).blur();
					return;
				}
				event.preventDefault();
				if (confirmResetOpen) setConfirmResetOpen(false);
				else if (cropActive) cancelCrop();
				else if (ocrOpen) setOcrOpen(false);
				else if (selectedId) setSelectedId(null);
				else window.close();
				return;
			}
			// The reset confirmation owns the keyboard until it is answered.
			if (confirmResetOpen) return;
			if (isEditableTarget(event.target)) return;
			if (cropActive && event.key === "Enter" && !mod) {
				event.preventDefault();
				applyCrop();
				return;
			}

			// Commands whose shortcuts can be changed in Settings.
			const command = commandFor(keymap, event, "editor");
			if (command) {
				if (cropActive && command !== "crop" && !command.startsWith("zoom")) {
					event.preventDefault();
					return;
				}
				// Copying selected text (in the text panel) stays the system's.
				if (command === "copy" && window.getSelection()?.toString()) return;
				event.preventDefault();
				runCommand(command);
				return;
			}

			if (mod) {
				if (key === "z") {
					event.preventDefault();
					cancelCrop();
					if (event.shiftKey) redo();
					else undo();
				} else if (key === "y") {
					event.preventDefault();
					cancelCrop();
					redo();
				} else if (key === "w") {
					event.preventDefault();
					window.close();
				}
				return;
			}
			if (event.altKey) return;
			if (cropActive) return;

			if ((event.key === "Delete" || event.key === "Backspace") && selectedId) {
				event.preventDefault();
				deleteSelected();
				return;
			}
			if (event.key.startsWith("Arrow") && selected) {
				event.preventDefault();
				const step = (event.shiftKey ? 10 : 1) * unit;
				const dx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
				const dy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
				const moved = translateAnnotation(selected, dx, dy);
				commit(
					annotationsRef.current.map((item) => (item.id === moved.id ? moved : item)),
					{ coalesceKey: `nudge:${moved.id}` },
				);
				return;
			}
			if (event.key === "Enter" && selected?.kind === "text") {
				event.preventDefault();
				beginText(selected, false);
				return;
			}
			if (event.key === "[" || event.key === "]") {
				const delta = event.key === "]" ? 1 : -1;
				const next = Math.min(2, Math.max(0, effectiveStyle.strokeSize + delta)) as SizeIndex;
				applyStyle({ strokeSize: next });
				return;
			}
		};
		const runCommand = (command: KeymapCommand) => {
			if (command.startsWith("tool.")) {
				const tool = command.slice("tool.".length) as Tool;
				if (TOOL_ORDER.includes(tool)) setTool(tool);
				return;
			}
			switch (command) {
				case "crop":
					toggleCrop();
					break;
				case "zoomIn":
					stageRef.current?.zoomIn();
					break;
				case "zoomOut":
					stageRef.current?.zoomOut();
					break;
				case "zoomActual":
					stageRef.current?.actualSize();
					break;
				case "zoomFit":
					stageRef.current?.fit();
					break;
				case "copy":
					void copyImage(copyCloses);
					break;
				case "copyAndClose":
					void copyImage(true);
					break;
				case "quickSave":
					void quickSave();
					break;
				case "saveAs":
					void saveAs();
					break;
				case "stitch":
					void captureForStitch();
					break;
				case "ocr":
					if (SUPPORTS_OCR) toggleOcr();
					break;
				case "smartRedact":
					void smartRedact();
					break;
				case "pin":
					void pin();
					break;
				case "duplicate":
					duplicateSelected();
					break;
				case "toggleInspector":
					toggleInspector();
					break;
			}
		};
		window.addEventListener("keydown", handleKeyDown);
		return () => window.removeEventListener("keydown", handleKeyDown);
	}, [
		applyCrop,
		applyStyle,
		beginText,
		cancelCrop,
		captureForStitch,
		commit,
		confirmResetOpen,
		copyCloses,
		copyImage,
		cropActive,
		deleteSelected,
		duplicateSelected,
		effectiveStyle.strokeSize,
		keymap,
		ocrOpen,
		pin,
		quickSave,
		redo,
		saveAs,
		selected,
		selectedId,
		setTool,
		smartRedact,
		toggleInspector,
		toggleCrop,
		toggleOcr,
		undo,
		unit,
	]);

	const outputSize = layout ? { w: layout.width, h: layout.height } : { w: 0, h: 0 };
	const stitchPieceViews = useMemo(
		() => editableStitch.pieces.map((piece) => ({ id: piece.id, src: piece.image instanceof HTMLImageElement
			? piece.image.src
			: thumbnailFrom((ctx, size) => {
				const { width, height } = sourceSize(piece.image);
				const ratio = size / Math.max(width, height);
				ctx.drawImage(piece.image, (size - width * ratio) / 2, (size - height * ratio) / 2, width * ratio, height * ratio);
			}) })),
		[editableStitch.pieces],
	);
	const styleBarFloats = styleBarMode === "floating";
	const contextBar =
		image && contextKind && !cropActive ? (
			<ContextBar
				kind={contextKind}
				style={effectiveStyle}
				onChange={applyStyle}
				hasSelection={Boolean(selected) && !editing}
				onDelete={deleteSelected}
				onDuplicate={duplicateSelected}
				variant={styleBarFloats ? "floating" : "inline"}
				compactColors={styleBarMode === "compact"}
				onSmartRedact={SUPPORTS_OCR ? () => void smartRedact() : undefined}
				smartRedactBusy={smartRedacting}
			/>
		) : null;

	return (
		<div className="relative flex h-screen flex-col overflow-hidden bg-[var(--qs-bg)] text-[var(--qs-text)] select-none">
			<input
				ref={fileInputRef}
				type="file"
				accept="image/png,image/jpeg,image/webp,image/gif,image/bmp"
				multiple
				hidden
				onChange={(event) => {
					const files = Array.from(event.currentTarget.files ?? []);
					event.currentTarget.value = "";
					void addImportedFiles(files, "toast.importFailed");
				}}
			/>
			<Toolbar
				tool={tool}
				onToolChange={setTool}
				canUndo={!cropActive && history.past.length > 0}
				canRedo={!cropActive && history.future.length > 0}
				onUndo={undo}
				onRedo={redo}
				ready={Boolean(image) && !cropActive}
				cropActive={cropActive}
				onCrop={toggleCrop}
				onCopy={() => void copyImage(copyCloses)}
				onQuickSave={() => void quickSave()}
				onSaveAs={() => void saveAs()}
				onPin={() => void pin()}
				ocrOpen={ocrOpen}
				onToggleOcr={toggleOcr}
				inspectorOpen={inspectorOpen}
				onToggleInspector={toggleInspector}
				onStitch={() => void captureForStitch()}
				onPasteFromClipboard={pasteFromClipboard}
				onImportFromFile={importFromFile}
				onReset={requestReset}
				styleBar={styleBarFloats ? null : contextBar}
				styleBarProbes={styleBarProbes}
				onStyleBarModeChange={setStyleBarMode}
			/>
			<div className="relative flex min-h-0 flex-1">
				<Stage
					ref={stageRef}
					image={image}
					unit={unit}
					settings={settings}
					layout={layout}
					wallpaper={wallpaper}
					annotations={annotations}
					selectedId={selectedId}
					editing={editing}
					tool={tool}
					toolStyle={toolStyle}
					onSelect={setSelectedId}
					onCommit={commit}
					onBeginText={beginText}
					onEditingChange={(annotation) =>
						setEditing((current) => (current ? { ...current, annotation } : current))
					}
					onFinishText={finishText}
					cropActive={cropActive}
					crop={cropDraft}
					onCropChange={setCropDraft}
					onCropApply={applyCrop}
					onCropCancel={cancelCrop}
					topMargin={styleBarFloats ? STAGE_TOP_MARGIN.floating : STAGE_TOP_MARGIN.clear}
				>
					{styleBarFloats && contextBar}
				</Stage>
				{!image && (
					<div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center px-6">
						<div className="qs-no-drag pointer-events-auto flex w-full max-w-sm flex-col items-center gap-4 rounded-[16px] border border-[var(--qs-border)] bg-[var(--qs-panel-raised)] px-8 py-7 text-center shadow-[0_8px_28px_rgba(0,0,0,0.18)]">
							<Images size={36} strokeWidth={1.5} className="text-[var(--qs-text-3)]" />
							<div>
								<p className="text-[15px] font-semibold">{t("empty.title")}</p>
								<p className="mt-1.5 text-[12px] leading-[1.5] text-[var(--qs-text-3)]">{t("empty.hint")}</p>
							</div>
							<div className="flex items-center gap-2">
								<button
									type="button"
									onClick={pasteFromClipboard}
									className="flex h-9 items-center gap-2 rounded-[9px] bg-[var(--qs-primary)] px-4 text-[13px] font-semibold text-[var(--qs-primary-text)] shadow-[0_1px_2px_rgba(0,0,0,0.16)] transition-[background-color] duration-100 hover:bg-[var(--qs-primary-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--qs-select)]"
								>
									<ClipboardPaste size={15} strokeWidth={2} />
									{t("empty.paste")}
								</button>
								<button
									type="button"
									onClick={importFromFile}
									className="flex h-9 items-center gap-2 rounded-[9px] border border-[var(--qs-border)] bg-[var(--qs-field)] px-4 text-[13px] font-medium text-[var(--qs-text)] transition-colors hover:border-[var(--qs-border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--qs-select)]"
								>
									<FolderOpen size={15} strokeWidth={1.75} />
									{t("empty.import")}
								</button>
							</div>
						</div>
					</div>
				)}
				<TextExtractionPanel
				key={sessionIdRef.current ?? "empty"}
					open={ocrOpen}
					onClose={closeOcr}
					onExtract={extractText}
					onCopyText={copyText}
				/>
				{inspectorOpen && image && !cropActive && (
					<Inspector
						settings={settings}
						presets={stylePresets}
						onApplyPreset={applyStylePreset}
						onCreatePreset={createStylePreset}
						onRenamePreset={renameStylePreset}
						onDeletePreset={deleteStylePreset}
						onChange={updateSettings}
						onWatermarkChange={updateWatermark}
						outputSize={outputSize}
						gradientThumbs={gradientThumbs}
						wallpaperThumbs={wallpaperThumbs}
						blurThumb={blurThumb}
						canSaveDefault={styleDefaults.canSave}
						restoreTarget={styleDefaults.restoreTarget}
						onSaveDefault={saveAsDefaultStyle}
						onRestoreDefault={restoreDefaultStyle}
						stitchSection={
							editableStitch.pieces.length > 1 ? (
								<StitchPanel
									pieces={stitchPieceViews}
									settings={stitch.settings}
									onSettingsChange={updateStitchSettings}
									onMove={movePiece}
									onRemove={removePiece}
									onAdd={() => void captureForStitch()}
								/>
							) : null
						}
					/>
				)}
			</div>
			{toast && <Toast toast={toast} />}
			{confirmResetOpen && (
				<div
					className="absolute inset-0 z-40 flex items-center justify-center bg-black/40 px-6"
					onClick={() => setConfirmResetOpen(false)}
				>
					<div
						role="alertdialog"
						aria-modal="true"
						aria-label={t("reset.title")}
						className="qs-no-drag w-full max-w-sm rounded-[16px] border border-[var(--qs-border)] bg-[var(--qs-panel-raised)] px-6 py-5 shadow-[0_12px_36px_rgba(0,0,0,0.3)]"
						onClick={(event) => event.stopPropagation()}
					>
						<p className="text-[15px] font-semibold">{t("reset.title")}</p>
						<p className="mt-1.5 text-[12px] leading-[1.5] text-[var(--qs-text-3)]">{t("reset.detail")}</p>
						<div className="mt-4 flex items-center justify-end gap-2">
							<button
								type="button"
								onClick={() => setConfirmResetOpen(false)}
								className="flex h-8 items-center rounded-[8px] border border-[var(--qs-border)] bg-[var(--qs-field)] px-3.5 text-[12px] font-medium text-[var(--qs-text)] transition-colors hover:border-[var(--qs-border-strong)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--qs-select)]"
							>
								{t("reset.cancel")}
							</button>
							<button
								type="button"
								autoFocus
								onClick={confirmReset}
								className="flex h-8 items-center rounded-[8px] bg-[var(--qs-danger)] px-3.5 text-[12px] font-semibold text-white transition-opacity duration-100 hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--qs-select)]"
							>
								{t("reset.confirm")}
							</button>
						</div>
					</div>
				</div>
			)}
		</div>
	);
}
