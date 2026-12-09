import type { Attachment, ImageMediaType, ImageSource } from "./types";

const SUPPORTED: string[] = ["image/png", "image/jpeg", "image/webp", "image/gif"];

/** Big enough for the agent to read a screenshot, small enough to send. */
const MAX_EDGE = 1600;
/** Under this, the original goes through untouched — re-encoding only softens
 * the text someone is asking the agent to read. */
const PASSTHROUGH_BYTES = 1_500_000;
const AVATAR_EDGE = 256;

/** Where an image block's bytes live, whichever shape it arrived in. */
export function imageSrc(source: ImageSource | undefined): string | undefined {
  if (!source) return undefined;
  if (source.type === "url") return source.url;
  if (source.type === "base64") return `data:${source.media_type};base64,${source.data}`;
  return undefined;
}

function readAsDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("could not read that file"));
    reader.readAsDataURL(blob);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("that file isn't an image this browser can read"));
    image.src = src;
  });
}

function split(dataUrl: string): { mediaType: string; data: string } {
  const match = /^data:([^;]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) throw new Error("unexpected image encoding");
  return { mediaType: match[1], data: match[2] };
}

/** WebP where it exists, JPEG where it doesn't. */
function encode(canvas: HTMLCanvasElement): { mediaType: ImageMediaType; data: string } {
  const webp = canvas.toDataURL("image/webp", 0.85);
  const dataUrl = webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/jpeg", 0.85);
  const { mediaType, data } = split(dataUrl);
  return { mediaType: mediaType as ImageMediaType, data };
}

function draw(image: HTMLImageElement, width: number, height: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("this browser refused a 2d canvas");
  context.drawImage(image, 0, 0, width, height);
  return canvas;
}

export async function toAttachment(file: File): Promise<Attachment> {
  if (!SUPPORTED.includes(file.type)) {
    throw new Error(`${file.name || "that file"} is not a png, jpeg, webp or gif`);
  }

  const dataUrl = await readAsDataUrl(file);
  const image = await loadImage(dataUrl);
  const edge = Math.max(image.naturalWidth, image.naturalHeight);
  const id = crypto.randomUUID();
  const name = file.name || "pasted image";

  if (file.size <= PASSTHROUGH_BYTES && edge <= MAX_EDGE) {
    return { kind: "image", id, name, mediaType: file.type as ImageMediaType, data: split(dataUrl).data };
  }

  // A resized GIF loses its animation; a 4000px screenshot loses nothing that
  // matters. Both beat pushing megabytes through the socket.
  const scale = Math.min(1, MAX_EDGE / edge);
  const canvas = draw(
    image,
    Math.max(1, Math.round(image.naturalWidth * scale)),
    Math.max(1, Math.round(image.naturalHeight * scale)),
  );
  return { kind: "image", id, name, ...encode(canvas) };
}

/** Square, centre-cropped, small — a profile picture, not a photo. */
export async function toAvatarDataUrl(file: File): Promise<string> {
  if (!SUPPORTED.includes(file.type)) {
    throw new Error("pick a png, jpeg, webp or gif");
  }

  const image = await loadImage(await readAsDataUrl(file));
  const side = Math.min(image.naturalWidth, image.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = AVATAR_EDGE;
  canvas.height = AVATAR_EDGE;

  const context = canvas.getContext("2d");
  if (!context) throw new Error("this browser refused a 2d canvas");
  context.drawImage(
    image,
    (image.naturalWidth - side) / 2,
    (image.naturalHeight - side) / 2,
    side,
    side,
    0,
    0,
    AVATAR_EDGE,
    AVATAR_EDGE,
  );

  const { mediaType, data } = encode(canvas);
  return `data:${mediaType};base64,${data}`;
}

/** Images off a paste or a drop, in the order they were given. */
export function imageFiles(list: FileList | DataTransferItemList | null): File[] {
  if (!list) return [];
  const files: File[] = [];
  for (let i = 0; i < list.length; i += 1) {
    const entry = list[i];
    const file = entry instanceof File ? entry : (entry as DataTransferItem).getAsFile();
    if (file && file.type.startsWith("image/")) files.push(file);
  }
  return files;
}
