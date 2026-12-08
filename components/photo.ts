// Turns a picture from the camera or the photo library into something small
// enough to send: scaled so its longer side is at most 1280px, as a JPEG.
export type Photo = { type: "image/jpeg"; data: string; preview: string };

export async function toPhoto(file: File): Promise<Photo> {
  if (!file.type.startsWith("image/")) throw new Error("That file is not a picture.");
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error("That picture could not be opened. Try a JPEG or PNG."); });
  const scale = Math.min(1, 1280 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const preview = canvas.toDataURL("image/jpeg", 0.8);
  return { type: "image/jpeg", data: preview.slice(preview.indexOf(",") + 1), preview };
}

export const MOST_PHOTOS = 4;

/** Adds the chosen files to the photos already picked, up to the most one message can carry. */
export async function addPhotos(have: Photo[], files: FileList | null): Promise<{ photos: Photo[]; note: string }> {
  const chosen = Array.from(files ?? []);
  const room = MOST_PHOTOS - have.length;
  const photos = [...have];
  let note = chosen.length > room ? `Up to ${MOST_PHOTOS} photos at a time. The rest were left out.` : "";
  for (const file of chosen.slice(0, Math.max(0, room))) {
    try { photos.push(await toPhoto(file)); } catch (e) { note = (e as Error).message; }
  }
  return { photos, note };
}
