import puppeteer from '/private/tmp/claude-502/s/251652232490/scratchpad/app/pt/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new' });
for (const [name, w, h] of [['disc_cover', 1280, 800], ['disc_detail', 600, 800]]) {
  const p = await b.newPage();
  await p.setViewport({ width: w, height: h, deviceScaleFactor: 2 });
  await p.goto('file://' + process.cwd() + '/' + name + '.html', { waitUntil: 'networkidle0' });
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: name + '.jpg', type: 'jpeg', quality: 90 });
}
await b.close();
