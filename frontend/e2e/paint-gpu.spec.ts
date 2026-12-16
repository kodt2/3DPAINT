import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { buildCubeGlb } from '../src/test/glbfactory';
import { registerViaUi, uniqueLogin, uploadGlbBuffer, waitForDrawn, waitForTerminalStatus } from './helpers';

/**
 * GPU dab prototype equivalence (step 6.5f, `?paintGpu=1`).
 *
 * The prototype must paint the same picture as the CPU path before it can be
 * considered at all: the same stroke is replayed with and without the flag and
 * the two results are compared. The comparison runs on the SAVED texture (the
 * PNG inside the rebuilt GLB), not on a screenshot: that is the artefact the
 * user keeps, and it is free of camera/lighting noise.
 */
async function register(page: Page): Promise<string> {
  const login = uniqueLogin('paint-gpu');
  await registerViaUi(page, login);
  await expect(page).toHaveURL(/\/spa\/library/);
  return login;
}

async function prepareModel(page: Page, name: string): Promise<string> {
  const model = await uploadGlbBuffer(
    page,
    name,
    buildCubeGlb({ withUv: true, withMaterial: true, embeddedTexture: true, markerTexture: true }),
  );
  expect(await waitForTerminalStatus(page, model.id)).toBe('Ready');
  return model.id;
}

async function paintAndSave(page: Page, modelId: string, search: string): Promise<void> {
  page.on('pageerror', (error) => console.log(`[gpu] pageerror: ${error.message}`));
  page.on('console', (message) => {
    if (message.type() === 'error') console.log(`[gpu] console.error: ${message.text()}`);
  });
  await page.goto(`/spa/models/${modelId}${search}`);
  await waitForDrawn(page);
  await page.getByRole('button', { name: 'Рисовать' }).click();

  const canvas = page.locator('.viewer-canvas-wrap canvas');
  const box = (await canvas.boundingBox())!;
  let start: { x: number; y: number } | null = null;
  for (const fy of [0.5, 0.45, 0.55, 0.4, 0.6]) {
    for (const fx of [0.5, 0.45, 0.55, 0.4, 0.6]) {
      const x = box.x + box.width * fx;
      const y = box.y + box.height * fy;
      await page.mouse.move(x, y);
      await page.mouse.down();
      const painting = await page.evaluate(() => document.body.classList.contains('paint-cursor'));
      await page.mouse.up();
      await page.waitForTimeout(30);
      if (painting) {
        start = { x, y };
        break;
      }
    }
    if (start) break;
  }
  expect(start, 'the model must be under the pointer').not.toBeNull();

  await page.mouse.move(start!.x - 24, start!.y);
  await page.mouse.down();
  for (let step = 1; step <= 24; step += 1) {
    await page.mouse.move(start!.x - 24 + step * 2, start!.y);
  }
  await page.mouse.up();
  await page.waitForTimeout(300);
  // Does the LIVE canvas show the stroke? (mask + composite on the GPU)
  const shot = await page.locator('.viewer-canvas-wrap canvas').screenshot();
  const shotRaw = await sharp(shot).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  let liveCyan = 0;
  for (let index = 0; index < shotRaw.data.length; index += 4) {
    if (shotRaw.data[index + 1]! > 150 && shotRaw.data[index + 2]! > 150 && shotRaw.data[index]! < 120) {
      liveCyan += 1;
    }
  }
  console.log(`[gpu] live cyan pixels in ${search}: ${liveCyan}`);

  const counters = await page.evaluate(() => {
    const api = (window as unknown as { __paintPerf?: { snapshot(): { counters: Record<string, number> } } })
      .__paintPerf;
    return api ? api.snapshot().counters : null;
  });
  console.log(`[gpu] counters ${search}: ${JSON.stringify(counters)}`);

  const panel = page.locator('.paint-panel');
  await panel.getByRole('button', { name: 'Сохранить' }).click();
  await expect(panel.getByText(/Сохранено/)).toBeVisible({ timeout: 90_000 });
  // Processing rebuilds the GLB with the painted texture.
  expect(await waitForTerminalStatus(page, modelId)).toBe('Ready');
}

/**
 * Downloads a GLB (the rebuilt one by default, the original with
 * `version=original`) and returns the first embedded texture as a PNG.
 */
async function texturePng(
  page: Page,
  modelId: string,
  version: 'latest' | 'original' = 'latest',
): Promise<Buffer> {
  const base = process.env.E2E_BASE_URL ?? 'http://localhost:18080';
  const query =
    version === 'original' ? 'version=original&target=original' : 'version=latest&target=glb';
  const response = await page.request.get(`${base}/api/models/${modelId}/download?${query}`);
  expect(response.ok()).toBe(true);
  const glb = Buffer.from(await response.body());

  let offset = 12;
  let json: {
    images?: { bufferView?: number; mimeType?: string }[];
    bufferViews?: { byteOffset?: number; byteLength?: number }[];
  } = {};
  let bin = Buffer.alloc(0);
  while (offset + 8 <= glb.length) {
    const length = glb.readUInt32LE(offset);
    const type = glb.readUInt32LE(offset + 4);
    const payload = glb.subarray(offset + 8, offset + 8 + length);
    if (type === 0x4e4f534a) json = JSON.parse(payload.toString('utf8'));
    if (type === 0x004e4942) bin = payload;
    offset += 8 + length;
  }
  const image = (json.images ?? [])[0];
  const view = json.bufferViews?.[image?.bufferView ?? -1];
  expect(view?.byteOffset, 'the rebuilt GLB must embed a texture').not.toBeUndefined();
  return Buffer.from(bin.subarray(view!.byteOffset!, view!.byteOffset! + view!.byteLength!));
}

test.describe('GPU dab prototype (6.5f)', () => {
  test('paints the same pixels as the CPU path', async ({ page }) => {
    test.setTimeout(300_000);
    await register(page);
    const cpuModel = await prepareModel(page, 'gpu-cpu.glb');
    const gpuModel = await prepareModel(page, 'gpu-gpu.glb');

    await paintAndSave(page, cpuModel, '?paintDebug=1');
    await paintAndSave(page, gpuModel, '?paintDebug=1&paintGpu=1');

    const original = await sharp(await texturePng(page, cpuModel, 'original'))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const cpuPng = await sharp(await texturePng(page, cpuModel))
      .raw()
      .toBuffer({ resolveWithObject: true });
    const gpuPng = await sharp(await texturePng(page, gpuModel))
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect(gpuPng.info.width).toBe(cpuPng.info.width);
    expect(gpuPng.info.height).toBe(cpuPng.info.height);

    // The brush colour is the panel's default violet (#8a2be2), so "painted" is
    // "differs from the original texture", not "is cyan".
    const paintedMask = (image: Buffer): Uint8Array => {
      const mask = new Uint8Array(image.length / 3);
      for (let index = 0; index < image.length; index += 3) {
        let delta = 0;
        for (let channel = 0; channel < 3; channel += 1) {
          delta = Math.max(delta, Math.abs(image[index + channel]! - original.data[index + channel]!));
        }
        mask[index / 3] = delta > 24 ? 1 : 0;
      }
      return mask;
    };
    const cpuMask = paintedMask(cpuPng.data);
    const gpuMask = paintedMask(gpuPng.data);
    let paintedCpu = 0;
    let paintedGpu = 0;
    let intersection = 0;
    let interiorDiff = 0;
    let interiorCount = 0;
    for (let pixel = 0; pixel < cpuMask.length; pixel += 1) {
      if (cpuMask[pixel]) paintedCpu += 1;
      if (gpuMask[pixel]) paintedGpu += 1;
      if (cpuMask[pixel] && gpuMask[pixel]) {
        intersection += 1;
        interiorCount += 1;
        for (let channel = 0; channel < 3; channel += 1) {
          const index = pixel * 3 + channel;
          interiorDiff += Math.abs(cpuPng.data[index]! - gpuPng.data[index]!);
        }
      }
    }
    const union = paintedCpu + paintedGpu - intersection;
    const iou = union > 0 ? intersection / union : 0;
    const meanInteriorDiff = interiorCount > 0 ? interiorDiff / (interiorCount * 3) : 0;
    console.log(
      `[gpu] paintedCpu=${paintedCpu} paintedGpu=${paintedGpu} IoU=${iou.toFixed(3)} ` +
        `meanInteriorDiff=${meanInteriorDiff.toFixed(2)}/255`,
    );
    expect(paintedCpu).toBeGreaterThan(500);
    // The two paths must agree on WHERE the stroke is (≥90 % overlap) and on
    // how it looks inside (≤ 12/255 mean difference, i.e. 8-bit rounding).
    expect(iou).toBeGreaterThan(0.9);
    expect(meanInteriorDiff).toBeLessThan(12);
  });
});
