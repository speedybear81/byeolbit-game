const assert = require('node:assert/strict');
const { mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { chromium } = require(process.env.BYEOLBIT_PLAYWRIGHT || 'playwright');

const gameUrl = pathToFileURL(resolve(process.argv.slice(2).find(arg => !arg.startsWith('--')) || 'index.html')).href;
const output = join(tmpdir(), 'byeolbit-browser-check');
const seed = Number(process.env.BYEOLBIT_SEED) || 7331;
const mobileSettings = {
  viewport: { width: 844, height: 390 },
  deviceScaleFactor: 3,
  hasTouch: true,
  isMobile: true
};
const stages = ['dokking', 'shadow', 'thunder', 'iceking', 'maskking', 'waveking'];
mkdirSync(output, { recursive: true });

async function open(browser, viewport, { fast = true, url = gameUrl, quality = 'full' } = {}) {
  const context = await browser.newContext(viewport);
  await context.addInitScript(({ seed, fast, quality }) => {
    let random = seed;
    Math.random = () => ((random = (1664525 * random + 1013904223) >>> 0) / 4294967296);
    localStorage.setItem('byeolbit-q', quality);
    const create = document.createElement.bind(document);
    window.__canvases = [];
    document.createElement = (tag, ...args) => {
      const element = create(tag, ...args);
      if (tag === 'canvas') __canvases.push(new WeakRef(element));
      return element;
    };
    window.__audioNodes = 0;
    for (const method of ['createOscillator', 'createBufferSource']) {
      const create = AudioContext.prototype[method];
      AudioContext.prototype[method] = function (...args) {
        __audioNodes++;
        return create.apply(this, args);
      };
    }
    if (fast) requestAnimationFrame = () => 1;
  }, { seed, fast, quality });
  const errors = [];
  const external = [];
  await context.route('**/*', route => {
    const url = route.request().url();
    if (url.startsWith('file:')) return route.continue();
    external.push(url);
    return route.abort();
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (['error', 'warning'].includes(message.type())) errors.push(message.text());
  });
  await page.goto(url);
  await page.waitForFunction(() => !!window.__game);
  return { page, context, errors, external };
}

const state = page => page.evaluate(() => __game.state);
const frames = (page, n) => page.evaluate(n => {
  for (let i = 0; i < n; i++) __game.update(1 / 60);
  __game.draw();
}, n);
async function tapCanvas(page, x, y, touch = false) {
  const canvas = await page.locator('#cv').boundingBox();
  const clientX = canvas.x + x * canvas.width / 960;
  const clientY = canvas.y + y * canvas.height / 540;
  if (touch) await page.touchscreen.tap(clientX, clientY);
  else await page.mouse.click(clientX, clientY);
}
async function dismissGift(page, touch) {
  await tapCanvas(page, 480, 280, touch);
  await frames(page, 40);
  await tapCanvas(page, 480, 280, touch);
  assert.equal(await page.evaluate(() => !!__game.giftOpen), false);
}

async function playStage(page, expectedBoss, touch) {
  assert.equal(await state(page), 'intro');
  await tapCanvas(page, 480, 425, touch);
  assert.equal(await state(page), 'play');
  const result = await page.evaluate(expectedBoss => {
    const game = __game;
    const input = game.inp[0];
    const player = game.players[0];
    const stats = { frames: 0, peakEnemies: 0, attacks: 0, specials: 0, jumps: 0 };
    for (; stats.frames < 15000 && game.state === 'play'; stats.frames++) {
      const g = game.G;
      const live = g.enemies.filter(e => !e.dead);
      stats.peakEnemies = Math.max(stats.peakEnemies, live.length);
      const target = live.filter(e => e.z < 60).sort((a, b) =>
        Math.abs(a.x - player.x) + 1.4 * Math.abs(a.y - player.y) -
        Math.abs(b.x - player.x) - 1.4 * Math.abs(b.y - player.y))[0];
      input.jx = 0; input.jy = 0; input.atk = false; input.atkHeld = false;
      const warning = g.hazards.some(h => h.t < .5 && (h.band ?
        Math.abs(h.y - player.y) < 35 :
        Math.abs(h.y - player.y) < h.r && Math.abs(h.x - player.x) < h.r + 10));
      const dash = live.some(e => e.state === 'dashwind' && e.t < .4 && Math.abs(e.y - player.y) < 42);
      if ((warning || dash) && player.z === 0) { input.jump = true; stats.jumps++; }
      if (!g.bossDead && target && (g.lock || g.boss)) {
        const dx = target.x - player.x, dy = target.y - player.y;
        const distance = Math.abs(dx);
        const reach = player.def.range + target.w;
        const canShoot = player.def.proj && distance < 400 && Math.abs(dy) < 25;
        const canHit = distance < reach - 6 && Math.abs(dy) < 30;
        if (distance > (canShoot ? 235 : reach - 17) || player.facing !== Math.sign(dx)) input.jx = Math.sign(dx);
        if (Math.abs(dy) > 8) input.jy = Math.sign(dy);
        if ((canShoot || canHit) && player.facing === Math.sign(dx) && player.z < 50) {
          input.atkHeld = true;
          if (player.atkCd <= 0 && !(g.hitstop > 0)) stats.attacks++;
        }
        if (player.sp >= 100 && player.x > g.camX - 30 && target.x < g.camX + 960 + 30) {
          input.sp = true;
          if (!(g.hitstop > 0)) stats.specials++;
        }
      } else if (!g.lock) input.jx = 1;
      game.update(1 / 60);
      if (stats.frames % 30 === 0) game.draw();
    }
    game.draw();
    return {
      ...stats, state: game.state, waves: game.G.wi, boss: game.G.boss?.kind,
      bossDefeated: game.G.bossDead, grade: game.G.grade, hp: player.hp,
      last: game.G.enemies.filter(e => !e.dead).map(e => [e.kind, e.hp, e.x, e.y]),
      position: [player.x, player.y], expectedBoss
    };
  }, expectedBoss);
  console.log('STAGE', JSON.stringify(result));
  assert.equal(result.state, 'clear');
  assert.equal(result.waves, 4);
  assert.equal(result.boss, expectedBoss);
  assert.equal(result.bossDefeated, true);
  await frames(page, 130);
  await tapCanvas(page, 480, 436, touch);
}

async function progress(browser, touch) {
  const viewport = touch ? mobileSettings : { viewport: { width: 1280, height: 720 } };
  const { page, context, errors, external } = await open(browser, viewport, { quality: touch ? 'lite' : 'full' });
  await frames(page, 1);
  await dismissGift(page, touch);
  await tapCanvas(page, 480, 220, touch);
  await tapCanvas(page, 210, 240, touch);
  for (const boss of stages) await playStage(page, boss, touch);
  assert.equal(await state(page), 'ending');
  await frames(page, 140);
  await page.screenshot({ path: join(output, touch ? 'ending-mobile.png' : 'ending.png') });
  const completion = await page.evaluate(() => ({
    grades: __game.save.best,
    unlocked: __game.save.unlocked,
    ending: __game.save.flags.ending,
    seen: Object.keys(__game.save.seen)
  }));
  assert.equal(completion.unlocked, 5);
  assert.equal(completion.ending, 1);
  assert.ok(completion.grades.every(grade => grade > 0));
  console.log('PROGRESS', JSON.stringify(completion));
  await tapCanvas(page, 480, 525, touch);
  assert.equal(await state(page), 'title');
  await page.reload();
  assert.equal(await page.evaluate(() => __game.save.flags.ending), 1);
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  await context.close();
}

async function features(browser) {
  const { page, context, errors, external } = await open(browser, { viewport: { width: 1280, height: 720 } });
  await frames(page, 1);
  await dismissGift(page);
  await tapCanvas(page, 570, 308);
  await page.locator('#nameIn').fill('예슬');
  await page.locator('#nameOk').click();
  await tapCanvas(page, 180, 308);
  await tapCanvas(page, 380, 175);
  await frames(page, 12);
  const first = await page.evaluate(() => __game.ITEMS.find(i => i.slot === 'hair'));
  const stars = await page.evaluate(() => __game.save.stars);
  assert.ok(stars >= first.price);
  await page.keyboard.press('Escape');
  assert.equal(await state(page), 'shop');
  await tapCanvas(page, 380, 175);
  await tapCanvas(page, 527, 448);
  assert.equal(await page.evaluate(id => __game.save.equip.byeol.hair === id, first.id), true);
  await tapCanvas(page, 380, 175);
  assert.equal(await page.evaluate(() => __game.save.equip.byeol.hair), undefined);
  await tapCanvas(page, 380, 175);
  assert.equal(await page.evaluate(id => __game.save.equip.byeol.hair === id, first.id), true);
  const tabs = await page.evaluate(() => __game.SHOP_TABS.map(([slot], index) => ({
    index, x: 350 + index * (__game.TAB_W + 4) + __game.TAB_W / 2,
    items: __game.ITEMS.filter(item => item.slot === slot)
  })));
  for (const { index, x, items } of tabs) {
    await tapCanvas(page, x, 91);
    const columns = items.length > 9 ? 4 : 3;
    const width = columns === 4 ? 140.5 : 190;
    for (const [i, item] of items.entries()) {
      if (item.id === first.id) continue;
      await tapCanvas(page, 350 + i % columns * (width + 8) + width / 2, 164 + Math.floor(i / columns) * 126);
      await frames(page, 10);
      await page.keyboard.press('Escape');
      assert.equal(await state(page), 'shop');
    }
    if (index === 8) await page.screenshot({ path: join(output, 'shop.png') });
  }
  await tapCanvas(page, 80, 39);
  await tapCanvas(page, 375, 308);
  assert.equal(await state(page), 'book');
  await frames(page, 1);
  await tapCanvas(page, 230, 39);
  await frames(page, 1);
  await tapCanvas(page, 230, 39);
  await tapCanvas(page, 80, 39);
  await tapCanvas(page, 780, 308);
  const code = await page.locator('#codeOut').inputValue();
  await page.locator('#codeIn').fill('bad code');
  await page.locator('#codeLoad').click();
  assert.match(await page.locator('#codeMsg').textContent(), /맞지|확인|틀렸/);
  await page.locator('#codeIn').fill(code);
  await page.locator('#codeLoad').click();
  await page.locator('#codeIn').fill('bad code');
  await page.locator('#codeLoad').click();
  assert.match(await page.locator('#codeMsg').textContent(), /맞지|확인|틀렸/);
  await page.locator('#codeIn').fill(code);
  await page.locator('#codeLoad').click();
  await page.locator('#codeLoad').click();
  assert.match(await page.locator('#codeMsg').textContent(), /불러왔어요/);
  await page.locator('#codeClose').click();
  await page.evaluate(() => localStorage.setItem('byeolbit-save-v1', '{broken'));
  await page.reload();
  assert.equal(await page.evaluate(() => __game.save.name), '예슬');
  assert.equal(await page.evaluate(id => __game.save.equip.byeol.hair === id, first.id), true);
  await tapCanvas(page, 480, 220);
  const tones = await page.evaluate(() => __audioNodes);
  // Set up the low-health event through the game's damage handler.
  await page.evaluate(() => {
    __game.beginRun(1);
    __game.setState('play');
    const player = __game.players[0];
    __game.damagePlayer(player, 93);
  });
  await frames(page, 210);
  assert.equal(await page.evaluate(() => __game.G.boys?.phase), 'dance');
  assert.ok(await page.evaluate(() => __game.G.boys.list.every(b => b.dance)));
  await page.screenshot({ path: join(output, 'concert.png') });
  await frames(page, 390);
  assert.equal(await page.evaluate(() => __game.G.boys), null);
  assert.equal(await page.evaluate(() => __game.players[0].hp), 37);
  assert.ok(await page.evaluate(tones => __audioNodes > tones, tones));
  await page.evaluate(() => __game.damagePlayer(__game.players[0], 40));
  await frames(page, 55);
  assert.equal(await state(page), 'over');
  await tapCanvas(page, 480, 220);
  assert.equal(await state(page), 'over');
  await tapCanvas(page, 340, 360);
  assert.equal(await state(page), 'intro');
  for (const id of ['byeol', 'sol', 'bom']) {
    await page.evaluate(id => {
      __game.chosen = [id];
      __game.beginRun(0);
      __game.setState('play');
      __game.players[0].sp = 100;
    }, id);
    await page.keyboard.press('c');
    await frames(page, 45);
    assert.equal(await page.evaluate(() => __game.G.cutin?.p.id), id);
    assert.equal(await page.evaluate(() => __game.players[0].sp), 0);
    assert.equal(await page.evaluate(() => __game.G.spq.length), 0);
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log('FEATURES gift, name, all shop previews, purchase/equip, sticker/badge tabs, save import and backup, concert music cues and healing, game-over retry and three specials');
  await context.close();
}

async function controls(browser, touch) {
  const options = touch ? mobileSettings : { viewport: { width: 1280, height: 720 } };
  const { page, context, errors, external } = await open(browser, options, { fast: false });
  await tapCanvas(page, 480, 280, touch);
  assert.equal(await page.evaluate(() => __game.giftOpen?.phase), 'open');
  for (let i = 0; i < 10 && await page.evaluate(() => !!__game.giftOpen); i++) {
    await page.waitForTimeout(120);
    await tapCanvas(page, 480, 280, touch);
  }
  assert.equal(await page.evaluate(() => __game.giftOpen), null);
  await tapCanvas(page, 480, 220, touch);
  assert.equal(await state(page), 'select');
  await tapCanvas(page, 845, 501, touch);
  await tapCanvas(page, 210, 240, touch);
  await tapCanvas(page, 480, 240, touch);
  assert.equal(await state(page), 'intro');
  await tapCanvas(page, 480, 425, touch);
  assert.equal(await state(page), 'play');
  const beforeX = await page.evaluate(() => __game.players.map(p => p.x));
  if (touch) {
    const cdp = await context.newCDPSession(page);
    const point = async (id, selector, dx = 0) => {
      const rect = await page.locator(selector).boundingBox();
      return { id, x: rect.x + rect.width / 2 + dx, y: rect.y + rect.height / 2 };
    };
    const move = await point(1, '#joy', 32);
    const jump = await point(2, '#bJ2');
    const attack = await point(3, '#bA');
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [move, jump, attack] });
    await page.waitForFunction(() => __game.players[1].z > 0 && __game.players[0].atkT > 0);
    await page.waitForTimeout(200);
    assert.ok(await page.evaluate(x => __game.players[0].x > x + 10, beforeX[0]));
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] });
    await page.waitForFunction(() => __game.inp.every(i => i.jx === 0 && i.jy === 0 && !i.atkHeld));
    await page.evaluate(() => { __game.players[1].sp = 100; });
    const special = await point(1, '#bS2');
    await page.touchscreen.tap(special.x, special.y);
    await page.waitForFunction(() => __game.G.cutin?.p.idx === 1);
    await page.screenshot({ path: join(output, 'mobile-landscape.png') });
    for (const width of [320, 390, 768]) {
      await page.setViewportSize({ width, height: 844 });
      const rects = await page.locator('#ctrl > div').evaluateAll(controls => controls.map(control => {
        const { left, top, right, bottom, width } = control.getBoundingClientRect();
        return { left, top, right, bottom, width };
      }));
      for (const [i, rect] of rects.entries()) {
        assert.ok(rect.width >= 44 && rect.left >= 0 && rect.right <= width && rect.top >= 0 && rect.bottom <= 844);
        for (const next of rects.slice(i + 1))
          assert.ok(rect.right <= next.left || rect.left >= next.right || rect.top >= next.bottom || rect.bottom <= next.top);
      }
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.screenshot({ path: join(output, 'mobile-portrait.png') });
    await page.locator('#touchPause').tap();
    assert.equal(await state(page), 'pause');
    await tapCanvas(page, 480, 262, true);
    assert.equal(await state(page), 'play');
  } else {
    await page.keyboard.down('d');
    await page.keyboard.down('ArrowRight');
    await page.keyboard.down('z');
    await page.keyboard.down('Comma');
    await page.keyboard.up('z');
    assert.deepEqual(await page.evaluate(() => __game.inp.map(i => i.atkHeld)), [false, true]);
    await page.waitForFunction(x => __game.players.every((p, i) => p.x > x[i] + 10), beforeX);
    await page.keyboard.press('x');
    await page.waitForFunction(() => __game.players[0].z > 0);
    await page.keyboard.press('p');
    assert.equal(await state(page), 'pause');
    assert.ok(await page.evaluate(() => __game.inp.every(i => !i.r && !i.atkHeld)));
    await page.keyboard.up('Comma');
    await page.keyboard.up('ArrowRight');
    await page.keyboard.up('d');
    await page.keyboard.press('p');
    assert.equal(await state(page), 'play');
    for (const [width, height] of [[1024, 768], [1920, 1080], [2560, 1440]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(({ width, height }) => {
        const canvas = document.querySelector('#cv');
        const bounds = canvas.getBoundingClientRect();
        const scale = Math.min(width / 960, height / 540);
        return Math.abs(bounds.width - 960 * scale) < 1 &&
          Math.abs(bounds.height - 540 * scale) < 1 &&
          canvas.width / canvas.height === 16 / 9 && canvas.width <= 1440;
      }, { width, height });
    }
  }
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  console.log(touch ? 'TOUCH multitouch movement/attack/jump, cancel, player two special, portrait/landscape layout and pause' :
    'KEYBOARD two-player movement, independent attack release, jump and pause');
  await context.close();
}

async function perf(browser) {
  const urls = [
    ['baseline', pathToFileURL(join(tmpdir(), 'byeolbit-baseline.html')).href],
    ['release', gameUrl]
  ];
  for (const quality of ['full', 'lite']) {
    for (const [name, url] of urls) {
      const viewport = quality === 'lite' ? mobileSettings : { viewport: { width: 1280, height: 720 } };
      const { page, context, errors, external } = await open(browser, viewport, { url, quality });
      const cdp = await context.newCDPSession(page);
      const data = await page.evaluate(({ quality, name }) => {
        const j = __game;
        const results = [];
        for (let stage = 0; stage < 6; stage++) {
          j.beginRun(stage);j.setState('play');
          j.inp[0].r = 1;
          while (!j.G.lock) j.update(1 / 60);
          j.inp[0].r = 0;
          for (let i = 0; i < 135; i++) j.update(1 / 60);
          const samples = [];
          for (let i = 0; i < 180; i++) {
            const start = performance.now();
            j.update(1 / 60);j.draw();
            if (i >= 30) samples.push(performance.now() - start);
          }
          results.push({ stage: stage + 1, samples, enemies: j.G.enemies.length });
        }
        const samples = results.flatMap(r => r.samples).sort((a, b) => a - b);
        return { quality, name, meanMs: samples.reduce((a, b) => a + b, 0) / samples.length,
          p95Ms: samples[Math.floor(samples.length * .95)], samples: samples.length };
      }, { quality, name });
      await cdp.send('HeapProfiler.collectGarbage');
      const heap = await cdp.send('Runtime.getHeapUsage');
      const canvases = await page.evaluate(() => {
        const active = [document.querySelector('canvas'), ...__canvases.map(ref => ref.deref()).filter(Boolean)];
        return { count: active.length, rgbaBytes: active.reduce((n, c) => n + c.width * c.height * 4, 0) };
      });
      console.log('PERF', JSON.stringify({ ...data, jsHeapBytes: heap.usedSize, ...canvases }));
      assert.deepEqual(errors, []);
      assert.deepEqual(external, []);
      if (name === 'release' && quality === 'full') {
        for (let i = 0; i < 6; i++) {
          await page.evaluate(i => { __game.beginRun(i);__game.setState('play');__game.draw(); }, i);
          await page.screenshot({ path: join(output, 'stage-' + (i + 1) + '.png') });
        }
      }
      await context.close();
    }
  }
}

async function sprites(browser) {
  const { page, context, errors, external } = await open(browser, { viewport: { width: 1280, height: 720 } });
  const data = await page.evaluate(async () => {
    const assets = JSON.parse(document.getElementById('hero-sprite-data').textContent);
    const lookup = new Map();
    await Promise.all(Object.entries(assets).map(async ([id, { src, frames }]) => {
      const image = new Image();
      image.src = src;
      await image.decode();
      for (const [x, y, w, h] of Object.values(frames)) {
        if (x < 0 || y < 0 || !w || !h || x + w > image.width || y + h > image.height)
          throw new Error(`Invalid frame for ${id}`);
      }
      lookup.set(src, { id, frames });
    }));
    const ctx = document.querySelector('#cv').getContext('2d');
    const draw = ctx.drawImage;
    window.__spriteDraws = [];
    ctx.drawImage = function (image, ...args) {
      const entry = lookup.get(image.src);
      if (entry) {
        const [x, y] = args;
        const pose = Object.keys(entry.frames).find(key => entry.frames[key][0] === x && entry.frames[key][1] === y);
        __spriteDraws.push({ id: entry.id, pose, mirrored: ctx.getTransform().a < 0 });
      }
      return draw.call(this, image, ...args);
    };
    return Object.fromEntries(Object.entries(assets).map(([id, { frames }]) => [id, Object.keys(frames)]));
  });
  assert.deepEqual(Object.keys(data), ['byeol', 'sol', 'bom']);
  for (const frames of Object.values(data)) assert.equal(frames.length, 11);
  await page.waitForFunction(() => {
    __game.setState('select');
    __spriteDraws.length = 0;
    __game.draw();
    return __spriteDraws.length === 3;
  }, undefined, { polling: 50 });
  await page.screenshot({ path: join(output, 'sprite-selection.png') });
  for (const id of Object.keys(data)) {
    const observed = await page.evaluate(id => {
      const j = __game;
      j.chosen = [id];
      j.beginRun(0);
      j.setState('play');
      const player = j.players[0];
      const input = j.inp[0];
      const draw = () => {
        __spriteDraws.length = 0;
        j.draw();
        return __spriteDraws.find(s => s.id === id && s.pose !== 'face');
      };
      const idle = draw()?.pose;
      const run = new Set();
      input.r = 1;
      for (let i = 0; i < 40; i++) {
        j.update(1 / 60);
        run.add(draw()?.pose);
      }
      input.r = 0;
      input.l = 1;
      j.update(1 / 60);
      const mirrored = draw()?.mirrored;
      input.l = 0;
      input.jump = true;
      j.update(1 / 60);
      const jump = draw()?.pose;
      for (let i = 0; i < 45; i++) j.update(1 / 60);
      const attacks = new Set();
      input.atkHeld = true;
      for (let i = 0; i < 24; i++) {
        j.update(1 / 60);
        attacks.add(draw()?.pose);
      }
      input.atkHeld = false;
      for (let i = 0; i < 20; i++) j.update(1 / 60);
      j.damagePlayer(player, 5);
      const hit = draw()?.pose;
      return { idle, run: [...run], mirrored, jump, attacks: [...attacks], hit };
    }, id);
    assert.equal(observed.idle, 'idle');
    assert.deepEqual(new Set(observed.run), new Set(['strideA', 'strideB', 'passA', 'passB']));
    assert.equal(observed.mirrored, true);
    assert.equal(observed.jump, 'jump');
    assert.deepEqual(new Set(observed.attacks), new Set(['strike', 'windup', 'recover']));
    assert.equal(observed.hit, 'hit');
    const contact = await page.evaluate(id => {
      const j = __game;
      j.beginRun(0);
      j.setState('play');
      const input = j.inp[0];
      const p = j.players[0];
      input.r = 1;
      for (let i = 0; i < 210 && !j.G.enemies.length; i++) j.update(1 / 60);
      const target = j.G.enemies[0];
      if (!target) throw new Error('No enemy reached during sprite contact test');
      target.x = p.x + 52;
      target.y = p.y;
      input.r = 0;
      input.atk = true;
      const hp = target.hp;
      j.update(1 / 60);
      __spriteDraws.length = 0;
      j.draw();
      return { damage: hp - target.hp, pose: __spriteDraws.find(s => s.id === id && s.pose !== 'face')?.pose };
    }, id);
    assert.equal(contact.pose, 'strike');
    assert.ok(contact.damage > 0);
    await page.screenshot({ path: join(output, `sprite-${id}-combat.png`) });
    console.log('SPRITES', id, observed, contact);
  }
  const customization = await page.evaluate(() => {
    const j = __game;
    j.chosen = ['byeol'];
    const draw = () => {
      j.beginRun(0);
      j.setState('play');
      __spriteDraws.length = 0;
      j.draw();
      return __spriteDraws.some(frame => frame.id === 'byeol');
    };
    j.save.equip.byeol = { hair: 'h_long' };
    const hair = draw();
    j.save.equip.byeol = {};
    j.save.outfit.byeol = 1;
    const outfit = draw();
    j.save.outfit.byeol = 0;
    j.save.equip.byeol = { fx: 'fx_rainbow', pet: 'rabbit' };
    const separateEffects = draw();
    return { hair, outfit, separateEffects };
  });
  assert.deepEqual(customization, { hair: false, outfit: false, separateEffects: true });
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
  await context.close();
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.BYEOLBIT_CHROME,
    args: ['--disable-background-networking', '--disable-component-update']
  });
  try {
    if (process.argv.includes('--features')) await features(browser);
    else if (process.argv.includes('--controls')) { await controls(browser, false);await controls(browser, true); }
    else if (process.argv.includes('--sprites')) await sprites(browser);
    else if (process.argv.includes('--perf')) await perf(browser);
    else await progress(browser, process.argv.includes('--mobile-run'));
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
