import test from "node:test";
import assert from "node:assert/strict";
import { assistantData, assistantServer } from "./assistant-fixture.mjs";
import { image, imageBlocks } from "./image-fixture.mjs";

const repo = "team/images";
const path = `projects/${repo}/assistant`;
async function shown(api, cookie = api.cookie) {
  const res = await fetch(`${api.origin}/api/v1/${path}`, {
    headers: { cookie },
  });
  assert.equal(res.status, 200);
  return res.json();
}

test("Assistant carries images to its computer, remembers them after restart and removes them with the chat", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const { thread } = await api.call(path, { images: [image] }, 200);
  assert.deepEqual(imageBlocks(api.requests.at(-1)), [image]);
  assert.deepEqual(assistantData(api.requests.at(-1)).images.current, [1]);
  assert.equal(api.sql("SELECT count(*) FROM assistant_images"), "1");
  assert.deepEqual(await shown(api, api.admin2), {});

  const next = await api.restart();
  const saved = await shown({ ...next, cookie: api.cookie });
  assert.equal(saved.history[0].message, "");
  assert.deepEqual(saved.history[0].images, [image]);
  const result = await next.post(
    `/api/v1/${path}`,
    { message: "Explain that image", thread },
    api.cookie,
  );
  assert.equal(result.status, 200, await result.text());
  assert.deepEqual(imageBlocks(api.requests.at(-1)), [image]);
  const context = assistantData(api.requests.at(-1));
  assert.deepEqual(context.history[0].images, [1]);
  assert.deepEqual(context.images.current, []);
  assert.ok(!JSON.stringify(context).includes(image.data));

  const removed = await next.post(
    `/api/v1/${path}/stop`,
    { thread },
    api.cookie,
  );
  assert.equal(removed.status, 200);
  assert.equal(api.sql("SELECT count(*) FROM assistant_images"), "0");
});

test("Assistant rejects unsupported and oversized images before calling the computer", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const bad = [
    { ...image, mediaType: "image/svg+xml" },
    { ...image, mediaType: "image/jpeg" },
    { ...image, data: "not base64" },
    { ...image, data: "" },
    { ...image, data: Buffer.alloc(5 * 1024 * 1024 + 1).toString("base64") },
  ];
  for (const invalid of bad) await api.call(path, { images: [invalid] }, 400);
  await api.call(path, { images: Array(5).fill(image) }, 400);
  await api.call(path, { start: true, images: [image] }, 400);
  const large = Buffer.alloc(3 * 1024 * 1024);
  Buffer.from(image.data, "base64").copy(large);
  await api.call(
    path,
    { images: Array(3).fill({ ...image, data: large.toString("base64") }) },
    413,
  );
  const medium = Buffer.alloc(2.8 * 1024 * 1024);
  Buffer.from(image.data, "base64").copy(medium);
  await api.call(
    path,
    { images: Array(3).fill({ ...image, data: medium.toString("base64") }) },
    400,
  );
  assert.equal(api.requests.length, 0);
  assert.equal(api.sql("SELECT count(*) FROM assistant_images"), "0");
});

test("a failed answer keeps its images for recovery and current attachments take priority over old images", async (t) => {
  const api = await assistantServer(t);
  await api.call("projects", { repo });
  const { thread } = await api.call(
    path,
    { message: "first", images: [image] },
    200,
  );
  await api.call(
    path,
    { message: "new", thread, images: Array(4).fill(image) },
    200,
  );
  assert.equal(imageBlocks(api.requests.at(-1)).length, 4);
  assert.equal(assistantData(api.requests.at(-1)).history[0].omittedImages, 1);
  api.responses.set("fail", 503);
  await api.call(path, { message: "fail", thread, images: [image] }, 502);
  assert.deepEqual((await shown(api)).failed.images, [image]);
  assert.equal(api.sql("SELECT count(*) FROM assistant_images"), "5");
});
