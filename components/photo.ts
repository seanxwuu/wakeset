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
