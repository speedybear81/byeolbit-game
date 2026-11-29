const fs = require('node:fs/promises');
const path = require('node:path');
const sharp = require(process.env.BYEOLBIT_SHARP || 'sharp');

const root = path.resolve(__dirname, '..');
const source = path.join(root, 'art', 'sprite-concepts', 'c-arcade');
const output = path.join(root, 'art', 'sprites', 'c-arcade');
const density = 1.5;
const height = 104;
const names = ['idle', 'strideA', 'strideB', 'jump', 'strike', 'hit'];
const extraNames = ['passA', 'passB', 'windup', 'recover'];
const markings = {
  byeol: {
    anchors: [274, 767, 1258, 264, 731, 1283], face: [276, 109, 158],
    extraAnchors: [333, 904, 317, 929], extraHeight: 539
  },
  sol: {
    anchors: [275, 780, 1264, 267, 749, 1270], face: [272, 120, 154],
    extraAnchors: [328, 933, 337, 935], extraHeight: 571
  },
  bom: {
    anchors: [258, 770, 1280, 268, 742, 1283], face: [252, 122, 155],
    extraAnchors: [326, 924, 329, 916], extraHeight: 550, extraSplit: 610
  }
};

async function load(filename) {
  return sharp(path.join(source, filename)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
}

function cell(sheet, column, row, columns, split) {
  const columnWidth = sheet.info.width / columns;
  return {
    left: Math.round(column * columnWidth),
    right: Math.round((column + 1) * columnWidth),
    top: row === 0 ? 0 : split,
    bottom: row === 0 ? split : sheet.info.height
  };
}

function bounds(sheet, region) {
  const { left, right, top, bottom } = region;
  let x0 = right, y0 = bottom, x1 = left, y1 = top;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      if (sheet.data[(y * sheet.info.width + x) * 4 + 3] < 40) continue;
      x0 = Math.min(x, x0); x1 = Math.max(x + 1, x1);
      y0 = Math.min(y, y0); y1 = Math.max(y + 1, y1);
    }
  }
  if (x0 >= x1 || y0 >= y1) throw new Error('Pose crop is empty');
  if (x0 < left + 2 || x1 > right - 2 || y0 < top + 2 || y1 > bottom - 2) {
    throw new Error(`Pose touches crop boundary: ${JSON.stringify({ region, x0, y0, x1, y1 })}`);
  }
  return { x0, y0, x1, y1 };
}

async function crop(sheet, area, width, height) {
  const { x0, y0, x1, y1 } = area;
  const raw = { width: x1 - x0, height: y1 - y0, channels: 4 };
  const pixels = Buffer.alloc(raw.width * raw.height * 4);
  for (let y = y0; y < y1; y++) {
    const start = (y * sheet.info.width + x0) * 4;
    sheet.data.copy(pixels, (y - y0) * raw.width * 4, start, start + raw.width * 4);
  }
  for (let i = 0; i < pixels.length; i += 4) {
    const alpha = pixels[i + 3];
    if (alpha <= 12) pixels.fill(0, i, i + 4);
    else if (alpha >= 248) pixels[i + 3] = 255;
  }
  return sharp(pixels, { raw }).resize(width, height, { fit: 'fill' }).png().toBuffer();
}

async function pose(name, sheet, region, scale, anchor, measured = bounds(sheet, region)) {
  const { x0, y0, x1, y1 } = measured;
  const area = {
    x0: Math.max(region.left, x0 - 4), y0: Math.max(region.top, y0 - 4),
    x1: Math.min(region.right, x1 + 4), y1: Math.min(region.bottom, y1 + 4)
  };
  const width = Math.round((area.x1 - area.x0) * scale);
  const height = Math.round((area.y1 - area.y0) * scale);
  const ax = Math.round((anchor - area.x0) * width / (area.x1 - area.x0));
  const ay = Math.round((y1 - area.y0) * height / (area.y1 - area.y0)) + (name === 'jump' ? 12 : 0);
  return { name, width, height, ax, ay, input: await crop(sheet, area, width, height) };
}

async function makeAtlas(id, settings) {
  const [base, extra] = await Promise.all([load(`${id}-poses.png`), load(`${id}-inbetweens.png`)]);
  if (base.info.width !== 1536 || base.info.height !== 1024) throw new Error(`Unexpected sheet size for ${id}`);
  const regions = names.map((_, i) => cell(base, i % 3, i < 3 ? 0 : 1, 3, 492));
  const idle = bounds(base, regions[0]);
  const scale = height * density / (idle.y1 - idle.y0);

  const split = settings.extraSplit ?? Math.round(extra.info.height / 2);
  const extraRegions = extraNames.map((_, i) => cell(extra, i % 2, i < 2 ? 0 : 1, 2, split));
  const extraBounds = extraRegions.map(region => bounds(extra, region));
  const extraScale = height * density / settings.extraHeight;
  const frames = await Promise.all([
    ...names.map((name, i) => pose(name, base, regions[i], scale, settings.anchors[i])),
    ...extraNames.map((name, i) => pose(name, extra, extraRegions[i], extraScale, settings.extraAnchors[i], extraBounds[i]))
  ]);

  const [cx, cy, size] = settings.face;
  const faceArea = { x0: cx - (size >> 1), y0: cy - (size >> 1) };
  faceArea.x1 = faceArea.x0 + size;
  faceArea.y1 = faceArea.y0 + size;
  frames.push({ name: 'face', width: 112, height: 112, ax: 0, ay: 0, input: await crop(base, faceArea, 112, 112) });

  const composites = [];
  const layout = {};
  let width = 0;
  let top = 4;
  for (let next = 0; next < frames.length; next += 4) {
    const row = frames.slice(next, next + 4);
    let left = 4;
    for (const frame of row) {
      composites.push({ input: frame.input, left, top });
      layout[frame.name] = [left, top, frame.width, frame.height, frame.ax, frame.ay];
      left += frame.width + 8;
    }
    width = Math.max(width, left - 4);
    top += Math.max(...row.map(frame => frame.height)) + 8;
  }
  const atlasHeight = top - 4;
  const atlas = await sharp({
    create: { width, height: atlasHeight, channels: 4, background: '#00000000' }
  }).composite(composites).webp({ quality: 92, alphaQuality: 100, smartSubsample: true, effort: 6 }).toBuffer();
  await fs.writeFile(path.join(output, `${id}.webp`), atlas);
  console.log(id, `${width}×${atlasHeight}`, atlas.length, 'bytes');
  return { density, frames: layout, src: `data:image/webp;base64,${atlas.toString('base64')}` };
}

async function main() {
  await fs.mkdir(output, { recursive: true });
  const entries = await Promise.all(Object.entries(markings).map(async ([id, settings]) => [id, await makeAtlas(id, settings)]));
  const spriteData = JSON.stringify(Object.fromEntries(entries));
  const file = path.join(root, 'index.html');
  const html = await fs.readFile(file, 'utf8');
  const marker = /(<script type="application\/json" id="hero-sprite-data">)[\s\S]*?(<\/script>)/;
  if (!marker.test(html)) throw new Error('Expected the hero-sprite-data block in index.html');
  await fs.writeFile(file, html.replace(marker, (_, start, end) => `${start}${spriteData}${end}`));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
