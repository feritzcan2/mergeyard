export type AssistantImage = { mediaType: string; data: string };
export const MAX_IMAGES = 4;
const EACH = 5 * 1024 * 1024;
const TOTAL = 8 * 1024 * 1024;

export function imageUrl(image: AssistantImage) {
  return `data:${image.mediaType};base64,${image.data}`;
}
export function imageLimit(images: AssistantImage[]) {
  if (images.length > MAX_IMAGES) return "Attach at most 4 images per message.";
  const bytes = images.reduce(
    (sum, image) =>
      sum +
      (image.data.length * 3) / 4 -
      (image.data.match(/=*$/)?.[0].length ?? 0),
    0,
  );
  return bytes > TOTAL
    ? "The images in a message must total 8 MB or less."
    : "";
}
export async function readImage(file: File): Promise<AssistantImage> {
  if (
    !["image/png", "image/jpeg", "image/gif", "image/webp"].includes(file.type)
  )
    throw Error("Use a PNG, JPEG, GIF or WebP image.");
  if (file.size > EACH) throw Error("Each image must be 5 MB or smaller.");
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      resolve({
        mediaType: file.type,
        data: String(reader.result).split(",")[1],
      });
    reader.onerror = () =>
      reject(Error("The image could not be read. Copy it again."));
    reader.readAsDataURL(file);
  });
}

export function AssistantImages({
  images,
  remove,
}: {
  images?: AssistantImage[];
  remove?: (index: number) => void;
}) {
  if (!images?.length) return null;
  return (
    <div
      className="paImages"
      role="group"
      aria-label={remove ? "Attached images" : "Sent images"}
    >
      {images.map((image, index) => (
        <div className="paImage" key={index}>
          <img src={imageUrl(image)} alt={`Attached image ${index + 1}`} />
          {remove && (
            <button
              type="button"
              aria-label={`Remove image ${index + 1}`}
              onClick={() => remove(index)}
            >
              ×
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
