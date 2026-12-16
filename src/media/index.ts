/**
 * M8 media: decode input_image data URLs into the isolated dir, dedupe, keep the last N images.
 *
 * Task: T15 (see docs/04-milestones-and-tasks.md). Design: docs/02-technical-design.md §6.8.
 * Depends only on src/types.
 *
 *   const images = await prepareImages(req, isolation.cwd);
 *   renderPrompt(req, { renderImage: images.renderImage, imagesAsFiles: images.saved.length > 0 });
 */
export {
  prepareImages,
  imageReference,
  DEFAULT_MAX_IMAGES,
  DEFAULT_MAX_IMAGE_BYTES,
  IMAGE_DIR,
} from './images.js';
export type { ImagePart, MediaOptions, PreparedImages, SavedImage } from './images.js';
