// A long scrolling capture can reach 30,000 pixels. Keep image dimensions
// below the canvas limits and bound the decoded size of imported rasters.
export const MAX_PNG_DIMENSION = 32_000;
export const MAX_PNG_PIXELS = 120_000_000;
export const MAX_CAPTURE_PNG_BYTES = 160 * 1024 * 1024;
