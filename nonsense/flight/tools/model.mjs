// Pack the supplied assembly for the browser. Preserve the vertex positions and material slots.
import { MeshoptEncoder } from './meshopt_encoder.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { gzipSync, gunzipSync } from 'node:zlib';

const glb = readFileSync('../../models/v1_flight/V1_flight.glb');
const end = 20 + glb.readUInt32LE(12);
const json = JSON.parse(glb.subarray(20, end));
const binary = glb.subarray(end + 8);
const acc = new Map(json.accessors.map((a) => [a.bufferView, a]));
const images = new Map(json.images.map((i) => [i.bufferView, i]));
const out = [];
let length = 0;
function append(data) {
  const offset = length;
  out.push(data, Buffer.alloc(-data.length & 3));
  length += (data.length + 3) & ~3;
  return { buffer: 0, byteOffset: offset, byteLength: data.length };
}
await MeshoptEncoder.ready;
for (const [index, view] of json.bufferViews.entries()) {
  const data = binary.subarray(view.byteOffset, view.byteOffset + view.byteLength);
  const image = images.get(index);
  if (image) {
    const large = /Ink_tree|silicon|board|label|pico|cell|envelope|jetpack|copper_mask/i.test(image.name);
    const resized = execFileSync(
      'magick',
      [
        'png:-',
        '-resize',
        large ? '1024x1024>' : '512x512>',
        '-strip',
        '-quality',
        /Normal|Ink_tree/.test(image.name) ? '94' : '87',
        'webp:-',
      ],
      { input: data, maxBuffer: 10e6 },
    );
    image.mimeType = 'image/webp';
    Object.assign(view, append(resized));
  } else {
    const { count } = acc.get(index);
    const mode = view.target === 34963 ? 'TRIANGLES' : 'ATTRIBUTES';
    const byteStride = view.byteLength / count;
    const buffer = MeshoptEncoder.encodeGltfBuffer(data, count, byteStride, mode);
    view.extensions = { EXT_meshopt_compression: { ...append(buffer), byteStride, count, mode } };
    view.buffer = 1;
  }
}
for (const t of json.textures) {
  t.extensions = { EXT_texture_webp: { source: t.source } };
  delete t.source;
}
json.extensionsRequired = ['EXT_meshopt_compression', 'EXT_texture_webp'];
json.extensionsUsed.push(...json.extensionsRequired);
json.buffers = [
  { byteLength: length },
  { ...json.buffers[0], extensions: { EXT_meshopt_compression: { fallback: true } } },
];
let header = JSON.stringify(json);
const j = Buffer.from(header + ' '.repeat(-Buffer.byteLength(header) & 3));
function words(...w) {
  return Buffer.from(new Uint32Array(w).buffer);
}
const result = Buffer.concat([
  words(0x46546c67, 2, 28 + j.length + length, j.length, 0x4e4f534a),
  j,
  words(length, 0x004e4942),
  ...out,
]);
const compressed = gzipSync(result, { level: 9 });
if (compressed.length >= result.length || !gunzipSync(compressed).equals(result))
  throw new Error('Flight model failed gzip size or round-trip verification');
writeFileSync('public/flight.glb.gz', compressed);
console.log('Flight model', result.length, 'bytes, compressed to', compressed.length);
