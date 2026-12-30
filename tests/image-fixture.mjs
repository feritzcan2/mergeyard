// A 1×1 PNG. Kept in text so tests can also paste it through ClipboardEvent.
export const image = {
  mediaType: "image/png",
  data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
};
export const imageBlocks = (payload) =>
  payload.messages[0].content
    .filter((part) => part.type === "image")
    .map(({ source }) => ({ mediaType: source.media_type, data: source.data }));
