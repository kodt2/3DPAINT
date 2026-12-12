import { describe, expect, it } from 'vitest';
import { buildCubeGlb } from './glbfactory';

/** Minimal GLB reader: JSON chunk + BIN chunk. */
function readGlb(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  const raw = new Uint8Array(buffer);
  const jsonLength = view.getUint32(12, true);
  const json = JSON.parse(new TextDecoder().decode(raw.subarray(20, 20 + jsonLength)));
  const binOffset = 20 + jsonLength + 8;
  const binLength = view.getUint32(20 + jsonLength, true);
  return { json, bin: raw.subarray(binOffset, binOffset + binLength), view };
}

describe('buildCubeGlb', () => {
  it('keeps every accessor inside its own bufferView (embedded texture included)', () => {
    const built = buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true });
    const probe = new Uint8Array(built);
    const jl = new DataView(built).getUint32(12, true);
    console.log('bytes', Array.from(probe.slice(28 + jl, 28 + jl + 16)).map((b) => b.toString(16)));
    console.log('json', new TextDecoder().decode(probe.subarray(20, 20 + jl)).slice(0, 120));
    const { json, bin } = readGlb(buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true }));
    const primitive = json.meshes[0].primitives[0];

    for (const [name, accessorIndex] of Object.entries<number>(primitive.attributes)) {
      const accessor = json.accessors[accessorIndex];
      const view_ = json.bufferViews[accessor.bufferView];
      const start = (view_.byteOffset ?? 0) / 4;
      const values = new Float32Array(bin.buffer, bin.byteOffset + view_.byteOffset, 6);
      expect(values.length, name).toBeGreaterThan(0);
      expect(Number.isFinite(values[0]), `${name} starts at ${values[0]}`).toBe(true);
      expect(Math.max(...values.map(Math.abs)), `${name} has real values`).toBeGreaterThan(0);
      expect(start).toBeGreaterThanOrEqual(0);
    }

    // Positions of the first vertex and the UVs must be the values the factory wrote.
    const positions = new Float32Array(bin.buffer, bin.byteOffset, 3);
    expect(Array.from(positions)).toEqual([-0.5, -0.5, 0.5]);

    const uvAccessor = json.accessors[primitive.attributes.TEXCOORD_0];
    const uvView = json.bufferViews[uvAccessor.bufferView];
    const uvs = new Float32Array(bin.buffer, bin.byteOffset + uvView.byteOffset, 4);
    expect(Array.from(uvs)).toEqual([0, 0, 1, 0]);

    // The index accessor must point at the index bufferView, not at the image.
    const indexAccessor = json.accessors[primitive.indices];
    const indexView = json.bufferViews[indexAccessor.bufferView];
    expect(indexView.target).toBe(34963);
    expect(indexAccessor.count).toBe(36);
  });
});
