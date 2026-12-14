/**
 * GLB (glTF 2.0 binary) factory for tests (step 3c.3).
 *
 * Builds small valid GLB files in memory — a unit cube (24 vertices,
 * 12 triangles) with or without a UV set, optionally with a PBR material,
 * and optionally with an external image reference (to verify that the
 * viewer's trusted LoadingManager blocks URIs embedded in untrusted glTF).
 * No binary fixtures are committed: every test builds the file on the fly.
 */

import { encodePng, encodeSolidPng } from './png';

/**
 * A 2x2 white PNG (8-bit RGB): the smallest valid baseColor image for the paint
 * tests. Generated here on purpose — no binary assets in the repository.
 */
export const WHITE_PNG_2X2 = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00, 0x02, 0x08, 0x02, 0x00, 0x00, 0x00, 0xfd, 0xd4, 0x9a,
  0x73, 0x00, 0x00, 0x00, 0x09, 0x70, 0x48, 0x59, 0x73, 0x00, 0x00, 0x03, 0xe8, 0x00, 0x00, 0x03,
  0xe8, 0x01, 0xb5, 0x7b, 0x52, 0x6b, 0x00, 0x00, 0x00, 0x0e, 0x49, 0x44, 0x41, 0x54, 0x08, 0x99,
  0x63, 0xf8, 0x0f, 0x06, 0x0c, 0x10, 0x0a, 0x00, 0x53, 0xba, 0x0b, 0xf5, 0x6f, 0xec, 0x20, 0x31,
  0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** 64x64 asymmetric marker: grey quadrants + a black corner square. */
function markerPng(): Uint8Array {
  const size = 64;
  const data = new Uint8ClampedArray(size * size * 4);
  const levels = [30, 90, 150, 210];
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const quadrant = (y < size / 2 ? 0 : 2) + (x < size / 2 ? 0 : 1);
      const level = levels[quadrant];
      const i = (y * size + x) * 4;
      data[i] = level;
      data[i + 1] = level;
      data[i + 2] = level;
      data[i + 3] = 255;
    }
  }

  // Top-left corner marker: an unmistakable "is the image flipped?" anchor.
  for (let y = 0; y < 8; y += 1) {
    for (let x = 0; x < 8; x += 1) {
      const i = (y * size + x) * 4;
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = 255;
    }
  }

  return encodePng(size, size, data);
}

export interface CubeGlbOptions {
  /** Add a TEXCOORD_0 attribute (default true). */
  withUv?: boolean;
  /** Add a red PBR material to the primitive (default false). */
  withMaterial?: boolean;
  /**
   * Embed a 2x2 white PNG as the material's baseColor (paint slice 1 needs a
   * real image; the e2e suite paints over it and checks the rebuilt preview).
   */
  embeddedTexture?: boolean;
  /**
   * Embed an ASYMMETRIC baseColor image instead of the white 2x2: four grey
   * quadrants (30/90/150/210) plus a black 8x8 square in the top-left corner.
   * A symmetric texture hides orientation errors (TD-56); this one does not.
   */
  markerTexture?: boolean;
  /**
   * Resolution of the embedded baseColor image (default 2). The paint surface
   * follows the model's own texture when it is at least 512 px, so the load
   * measurements build 1024/2048 cubes with this option.
   */
  textureSize?: number;
  /**
   * Point the material's base color texture at an external URI. The viewer
   * must never fetch such a URI; the test asserts the parse fails and no
   * request is made.
   */
  externalImageUri?: string;
}

/** 6 faces x 4 vertices, face order: +Z, -Z, +X, -X, +Y, -Y. */
const CUBE_POSITIONS = new Float32Array([
  // +Z
  -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
  // -Z
  0.5, -0.5, -0.5, -0.5, -0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5,
  // +X
  0.5, -0.5, 0.5, 0.5, -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5,
  // -X
  -0.5, -0.5, -0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5, -0.5,
  // +Y
  -0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, -0.5, -0.5, 0.5, -0.5,
  // -Y
  -0.5, -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, -0.5, 0.5, -0.5, -0.5, 0.5,
]);

const CUBE_NORMALS = new Float32Array([
  0,
  0,
  1,
  0,
  0,
  1,
  0,
  0,
  1,
  0,
  0,
  1, // +Z
  0,
  0,
  -1,
  0,
  0,
  -1,
  0,
  0,
  -1,
  0,
  0,
  -1, // -Z
  1,
  0,
  0,
  1,
  0,
  0,
  1,
  0,
  0,
  1,
  0,
  0, // +X
  -1,
  0,
  0,
  -1,
  0,
  0,
  -1,
  0,
  0,
  -1,
  0,
  0, // -X
  0,
  1,
  0,
  0,
  1,
  0,
  0,
  1,
  0,
  0,
  1,
  0, // +Y
  0,
  -1,
  0,
  0,
  -1,
  0,
  0,
  -1,
  0,
  0,
  -1,
  0, // -Y
]);

/** Same (0,0)-(1,1) square on every face. */
const CUBE_UVS = new Float32Array([
  0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1, 0,
  0, 1, 0, 1, 1, 0, 1, 0, 0, 1, 0, 1, 1, 0, 1,
]);

const CUBE_INDICES = new Uint16Array([
  0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7, 8, 9, 10, 8, 10, 11, 12, 13, 14, 12, 14, 15, 16, 17, 18, 16,
  18, 19, 20, 21, 22, 20, 22, 23,
]);

export const CUBE_VERTEX_COUNT = 24;
export const CUBE_TRIANGLE_COUNT = 12;

export function buildCubeGlb(options: CubeGlbOptions = {}): ArrayBuffer {
  const {
    withUv = true,
    withMaterial = false,
    externalImageUri,
    embeddedTexture = false,
    textureSize = 2,
  } = options;
  const hasTexture = externalImageUri !== undefined || embeddedTexture;
  const baseColorPng = options.markerTexture
    ? markerPng()
    : embeddedTexture && textureSize > 2
      ? encodeSolidPng(textureSize, textureSize)
      : WHITE_PNG_2X2;

  const positionBytes = CUBE_POSITIONS.byteLength;
  const normalBytes = CUBE_NORMALS.byteLength;
  const uvBytes = withUv ? CUBE_UVS.byteLength : 0;
  const indexBytes = CUBE_INDICES.byteLength;

  const uvOffset = positionBytes + normalBytes;
  const indexOffset = uvOffset + uvBytes;
  // Paint slice 1 needs a real baseColor image in the file (the brush paints the
  // material's own texture): a 2x2 white PNG appended to the BIN chunk.
  const textureOffset = indexOffset + indexBytes;
  const textureBytes = embeddedTexture ? baseColorPng.byteLength : 0;
  const binLength = textureOffset + textureBytes;

  const attributes: Record<string, number> = { POSITION: 0, NORMAL: 1 };
  const bufferViews: Record<string, unknown>[] = [
    { buffer: 0, byteOffset: 0, byteLength: positionBytes, target: 34962 },
    { buffer: 0, byteOffset: positionBytes, byteLength: normalBytes, target: 34962 },
  ];
  const accessors: Record<string, unknown>[] = [
    {
      bufferView: 0,
      componentType: 5126,
      count: CUBE_VERTEX_COUNT,
      type: 'VEC3',
      min: [-0.5, -0.5, -0.5],
      max: [0.5, 0.5, 0.5],
    },
    { bufferView: 1, componentType: 5126, count: CUBE_VERTEX_COUNT, type: 'VEC3' },
  ];
  if (withUv) {
    attributes.TEXCOORD_0 = 2;
    bufferViews.push({
      buffer: 0,
      byteOffset: uvOffset,
      byteLength: uvBytes,
      target: 34962,
    });
    accessors.push({ bufferView: 2, componentType: 5126, count: CUBE_VERTEX_COUNT, type: 'VEC2' });
  }
  // Remember the index bufferView: the texture bufferView appended below must
  // not shift it (the index accessor used to rely on "the last one").
  const indexBufferView = bufferViews.length;
  bufferViews.push({ buffer: 0, byteOffset: indexOffset, byteLength: indexBytes, target: 34963 });
  if (embeddedTexture) {
    bufferViews.push({ buffer: 0, byteOffset: textureOffset, byteLength: textureBytes });
  }
  const indexAccessor = accessors.length;
  accessors.push({
    bufferView: indexBufferView,
    componentType: 5123,
    count: CUBE_INDICES.length,
    type: 'SCALAR',
  });

  const json: Record<string, unknown> = {
    asset: { version: '2.0', generator: '3dpaint-test-glbfactory' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'test-cube' }],
    meshes: [
      {
        primitives: [
          {
            attributes,
            indices: indexAccessor,
            ...(withMaterial || hasTexture ? { material: 0 } : {}),
          },
        ],
      },
    ],
    buffers: [{ byteLength: binLength }],
    bufferViews,
    accessors,
  };
  if (withMaterial || hasTexture) {
    const pbr: Record<string, unknown> = {
      // A textured cube multiplies the texture by the factor: white keeps the
      // embedded image visible (the paint e2e compares "before" vs "after").
      baseColorFactor: embeddedTexture ? [1, 1, 1, 1] : [1, 0, 0, 1],
      metallicFactor: 0,
      roughnessFactor: 0.8,
    };
    if (hasTexture) {
      pbr.baseColorTexture = { index: 0 };
      if (embeddedTexture) {
        json.images = [{ mimeType: 'image/png', bufferView: bufferViews.length - 1 }];
      } else {
        json.images = [{ uri: externalImageUri }];
      }
      json.textures = [{ source: 0 }];
    }
    json.materials = [{ name: 'test-red', pbrMetallicRoughness: pbr }];
  }

  const bin = new Uint8Array(binLength);
  // `set` with a typed array of another element type writes VALUES (each
  // float becomes 0 in a Uint8Array), so every write uses a byte view.
  bin.set(new Uint8Array(CUBE_POSITIONS.buffer, 0, CUBE_POSITIONS.byteLength), 0);
  bin.set(new Uint8Array(CUBE_NORMALS.buffer, 0, CUBE_NORMALS.byteLength), positionBytes);
  if (withUv) {
    bin.set(new Uint8Array(CUBE_UVS.buffer, 0, CUBE_UVS.byteLength), uvOffset);
  }
  bin.set(new Uint8Array(CUBE_INDICES.buffer, 0, CUBE_INDICES.byteLength), indexOffset);
  if (embeddedTexture) {
    bin.set(baseColorPng.subarray(0, textureBytes), textureOffset);
  }

  return assembleGlb(json, bin);
}

export interface LargeGlbOptions {
  /** Vertex count of the single indexed mesh (default 2 500 000). */
  vertexCount?: number;
  /** Triangle count of the single indexed mesh (default 2 000 000). */
  triangleCount?: number;
}

/**
 * A large GLB (~50 MB at the defaults: 2.5M vertices + 2M triangles) for
 * the streaming/progress test of the GLB loader. The geometry is degenerate
 * on purpose (repeated pattern) — the test cares about size, not shape.
 */
export function buildLargeGlb(options: LargeGlbOptions = {}): ArrayBuffer {
  const vertexCount = options.vertexCount ?? 2_500_000;
  const triangleCount = options.triangleCount ?? 2_000_000;

  const positions = new Float32Array(vertexCount * 3);
  const pattern = new Float32Array([
    -0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5, 0.5, 0.5, -0.5, 0.5, 0.5,
  ]);
  for (let i = 0; i < positions.length; i += 12) {
    positions.set(pattern, i);
  }

  const indices = new Uint32Array(triangleCount * 3);
  for (let t = 0; t < triangleCount; t++) {
    indices[t * 3] = t % vertexCount;
    indices[t * 3 + 1] = (t + 1) % vertexCount;
    indices[t * 3 + 2] = (t + 2) % vertexCount;
  }

  const positionBytes = positions.byteLength;
  const indexBytes = indices.byteLength;
  const bin = new Uint8Array(positionBytes + indexBytes);
  bin.set(new Uint8Array(positions.buffer), 0);
  bin.set(new Uint8Array(indices.buffer), positionBytes);

  const json: Record<string, unknown> = {
    asset: { version: '2.0', generator: '3dpaint-test-glbfactory' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'large-mesh' }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, indices: 1 }] }],
    buffers: [{ byteLength: bin.byteLength }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: positionBytes, target: 34962 },
      { buffer: 0, byteOffset: positionBytes, byteLength: indexBytes, target: 34963 },
    ],
    accessors: [
      {
        bufferView: 0,
        componentType: 5126,
        count: vertexCount,
        type: 'VEC3',
        min: [-0.5, -0.5, -0.5],
        max: [0.5, 0.5, 0.5],
      },
      { bufferView: 1, componentType: 5125, count: triangleCount * 3, type: 'SCALAR' },
    ],
  };

  return assembleGlb(json, bin);
}

/** Bytes that look like nothing glTF-related: the parse must fail. */
export function buildCorruptGlb(): ArrayBuffer {
  const bytes = new TextEncoder().encode(
    'not a glb at all - corrupt file for the viewer error-path test',
  );
  return bytes.buffer;
}

/**
 * A GLB with a fully valid container header (magic, version 2, consistent
 * length — passes the server-side magic-byte validation, step 3c.4) but a
 * garbage JSON chunk, so three.js's GLTFLoader.parse rejects it. Used by the
 * viewer E2E for the friendly parse-error path.
 */
export function buildHeaderValidCorruptGlb(): ArrayBuffer {
  const jsonBytes = new TextEncoder().encode('{"this is": not valid json,,}');
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonBytes.length + jsonPad);
  jsonChunk.set(jsonBytes);
  jsonChunk.fill(0x20, jsonBytes.length); // space padding (spec: 0x20)

  const totalLength = 12 + 8 + jsonChunk.length; // no BIN chunk
  const out = new ArrayBuffer(totalLength);
  const bytes = new Uint8Array(out);
  const view = new DataView(out);
  view.setUint32(0, 0x46546c67, true); // magic 'glTF'
  view.setUint32(4, 2, true); // glTF version
  view.setUint32(8, totalLength, true);
  let offset = 12;
  view.setUint32(offset, jsonChunk.length, true);
  offset += 4;
  view.setUint32(offset, 0x4e4f534a, true); // 'JSON'
  offset += 4;
  bytes.set(jsonChunk, offset);
  return out;
}

function assembleGlb(json: object, bin: Uint8Array): ArrayBuffer {
  const jsonBytes = new TextEncoder().encode(JSON.stringify(json));
  const jsonPad = (4 - (jsonBytes.length % 4)) % 4;
  const jsonChunk = new Uint8Array(jsonBytes.length + jsonPad);
  jsonChunk.set(jsonBytes);
  jsonChunk.fill(0x20, jsonBytes.length); // space padding (spec: 0x20)

  const binPad = (4 - (bin.byteLength % 4)) % 4;
  const binChunk = new Uint8Array(bin.byteLength + binPad);
  binChunk.set(bin); // zero padding is implicit

  const totalLength = 12 + 8 + jsonChunk.length + 8 + binChunk.length;
  const out = new ArrayBuffer(totalLength);
  const bytes = new Uint8Array(out);
  const view = new DataView(out);
  view.setUint32(0, 0x46546c67, true); // magic 'glTF'
  view.setUint32(4, 2, true); // glTF version
  view.setUint32(8, totalLength, true);
  let offset = 12;
  view.setUint32(offset, jsonChunk.length, true);
  offset += 4;
  view.setUint32(offset, 0x4e4f534a, true); // 'JSON'
  offset += 4;
  bytes.set(jsonChunk, offset);
  offset += jsonChunk.length;
  view.setUint32(offset, binChunk.length, true);
  offset += 4;
  view.setUint32(offset, 0x004e4942, true); // 'BIN\0' (little-endian bytes 42 49 4E 00)
  offset += 4;
  bytes.set(binChunk, offset);
  return out;
}

export interface MultiMaterialGlbOptions {
  /**
   * Both materials sample ONE image (the Mario/Spider-Man shape): the rebuild
   * must split it instead of overwriting the neighbour's pixels.
   */
  sharedAtlas?: boolean;
  /**
   * Tiling UVs (0..3) on both quads: the model then reports uvTiled and the UI
   * warns that a stroke may repeat.
   */
  tiledUv?: boolean;
  /** Edge length of the embedded baseColor image (default 64). */
  textureSize?: number;
}

/**
 * Two side-by-side quads with DIFFERENT materials and different textures
 * (step 6.5c-3). Left quad = material 0 (green), right = material 1 (blue);
 * with `sharedAtlas` both point at texture 0.
 *
 * Asymmetric by construction (left/right, different colours), so an orientation
 * or material-mixup mistake cannot pass unnoticed — the same reason the single
 * material factory got a marker texture in 6.5c-1.
 */
export function buildMultiMaterialGlb(options: MultiMaterialGlbOptions = {}): ArrayBuffer {
  const { sharedAtlas = false, tiledUv = false, textureSize = 64 } = options;

  // One CUBE, two material groups over the same index buffer: the first three
  // faces (+Z, -Z, +X) are material 0, the last three (-X, +Y, -Y) material 1.
  // A solid shape guarantees the ray hits *something* from the default camera,
  // which a pair of flat quads does not.
  const uvMax = tiledUv ? 3 : 1;
  const uvs = new Float32Array(CUBE_UVS.length);
  for (let i = 0; i < uvs.length; i += 2) {
    uvs[i] = CUBE_UVS[i] * uvMax;
    uvs[i + 1] = CUBE_UVS[i + 1] * uvMax;
  }

  const green = encodeSolidPng(textureSize, textureSize, [40, 160, 60, 255]);
  const blue = encodeSolidPng(textureSize, textureSize, [40, 70, 170, 255]);

  const positionBytes = CUBE_POSITIONS.byteLength;
  const normalBytes = CUBE_NORMALS.byteLength;
  const uvBytes = uvs.byteLength;
  const indexBytes = CUBE_INDICES.byteLength;
  const greenOffset = positionBytes + normalBytes + uvBytes + indexBytes;
  const blueOffset = greenOffset + green.byteLength;
  const binLength = blueOffset + (sharedAtlas ? 0 : blue.byteLength);

  const bufferViews: Record<string, unknown>[] = [
    { buffer: 0, byteOffset: 0, byteLength: positionBytes, target: 34962 },
    { buffer: 0, byteOffset: positionBytes, byteLength: normalBytes, target: 34962 },
    { buffer: 0, byteOffset: positionBytes + normalBytes, byteLength: uvBytes, target: 34962 },
    {
      buffer: 0,
      byteOffset: positionBytes + normalBytes + uvBytes,
      byteLength: indexBytes,
      target: 34963,
    },
    { buffer: 0, byteOffset: greenOffset, byteLength: green.byteLength },
  ];
  if (!sharedAtlas) {
    bufferViews.push({ buffer: 0, byteOffset: blueOffset, byteLength: blue.byteLength });
  }

  const accessors: Record<string, unknown>[] = [
    {
      bufferView: 0,
      componentType: 5126,
      count: CUBE_VERTEX_COUNT,
      type: 'VEC3',
      min: [-0.5, -0.5, -0.5],
      max: [0.5, 0.5, 0.5],
    },
    { bufferView: 1, componentType: 5126, count: CUBE_VERTEX_COUNT, type: 'VEC3' },
    { bufferView: 2, componentType: 5126, count: CUBE_VERTEX_COUNT, type: 'VEC2' },
    // Three faces (18 indices) per primitive over the same index buffer.
    { bufferView: 3, byteOffset: 0, componentType: 5123, count: 18, type: 'SCALAR' },
    { bufferView: 3, byteOffset: 36, componentType: 5123, count: 18, type: 'SCALAR' },
  ];

  const json: Record<string, unknown> = {
    asset: { version: '2.0', generator: '3dpaint-test-glbfactory' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'two-material-cube' }],
    meshes: [
      {
        primitives: [
          { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3, material: 0 },
          { attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 4, material: 1 },
        ],
      },
    ],
    materials: [
      {
        name: 'front-green',
        pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], baseColorTexture: { index: 0 } },
      },
      {
        name: 'top-blue',
        pbrMetallicRoughness: {
          baseColorFactor: [1, 1, 1, 1],
          baseColorTexture: { index: sharedAtlas ? 0 : 1 },
        },
      },
    ],
    images: sharedAtlas
      ? [{ mimeType: 'image/png', bufferView: 4 }]
      : [
          { mimeType: 'image/png', bufferView: 4 },
          { mimeType: 'image/png', bufferView: 5 },
        ],
    textures: sharedAtlas ? [{ source: 0 }] : [{ source: 0 }, { source: 1 }],
    buffers: [{ byteLength: binLength }],
    bufferViews,
    accessors,
  };

  const bin = new Uint8Array(binLength);
  bin.set(new Uint8Array(CUBE_POSITIONS.buffer, 0, positionBytes), 0);
  bin.set(new Uint8Array(CUBE_NORMALS.buffer, 0, normalBytes), positionBytes);
  bin.set(new Uint8Array(uvs.buffer, 0, uvBytes), positionBytes + normalBytes);
  bin.set(new Uint8Array(CUBE_INDICES.buffer, 0, indexBytes), positionBytes + normalBytes + uvBytes);
  bin.set(green, greenOffset);
  if (!sharedAtlas) bin.set(blue, blueOffset);

  return assembleGlb(json, bin);
}
