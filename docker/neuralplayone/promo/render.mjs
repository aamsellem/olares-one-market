import puppeteer from '/private/tmp/claude-502/s/251652232490/scratchpad/app/pt/node_modules/puppeteer-core/lib/esm/puppeteer/puppeteer-core.js';
const b = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: 'new', args: ['--allow-file-access-from-files'] });
for (const name of ['hero', 'grid']) {
  const p = await b.newPage();
  await p.setViewport({ width: 1200, height: 800, deviceScaleFactor: 2 });
  await p.goto('file://' + process.cwd() + '/' + name + '.html', { waitUntil: 'networkidle0' });
  await p.evaluate(() => document.fonts.ready);
  await p.screenshot({ path: name + '.png' });
}
await b.close();
