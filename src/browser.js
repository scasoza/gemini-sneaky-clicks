const os = require('os');
const path = require('path');
const puppeteer = require('puppeteer-extra');
const StealthPlugin = require('puppeteer-extra-plugin-stealth');
const UserAgent = require('user-agents');

puppeteer.use(StealthPlugin());

function randomViewport() {
  const sizes = [
    { width: 1366, height: 768, deviceScaleFactor: 1 },
    { width: 1440, height: 900, deviceScaleFactor: 1 },
    { width: 1600, height: 900, deviceScaleFactor: 1 },
    { width: 1920, height: 1080, deviceScaleFactor: 1 }
  ];
  return sizes[Math.floor(Math.random() * sizes.length)];
}

async function applyHardening(page, userAgent) {
  const ua = userAgent || new UserAgent({ deviceCategory: 'desktop' }).toString();
  await page.setUserAgent(ua);
  await page.setViewport(randomViewport());
  await page.setExtraHTTPHeaders({ 'Accept-Language': process.env.BROWSER_LANG || 'en-US,en;q=0.9' });

  await page.evaluateOnNewDocument(() => {
    Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    window.chrome = { runtime: {} };
    const originalQuery = window.navigator.permissions?.query;
    if (originalQuery) {
      window.navigator.permissions.query = (parameters) => parameters.name === 'notifications'
        ? Promise.resolve({ state: Notification.permission })
        : originalQuery(parameters);
    }
    Object.defineProperty(navigator, 'plugins', {
      get: () => [1, 2, 3]
    });
    Object.defineProperty(navigator, 'languages', {
      get: () => ['en-US', 'en']
    });
  });
}

async function launchStealthBrowser(options = {}) {
  const {
    headless = process.env.HEADLESS === '1',
    userDataDir = path.join(os.homedir(), '.local-chrome', 'gemini-profile'),
    slowMo = 40,
    executablePath,
    devtools = false
  } = options;

  const browser = await puppeteer.launch({
    headless: headless ? 'new' : false,
    slowMo,
    userDataDir,
    devtools,
    defaultViewport: null,
    executablePath,
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-features=IsolateOrigins,site-per-process,BlockInsecurePrivateNetworkRequests',
      '--mute-audio',
      '--disable-notifications',
      '--disable-infobars',
      '--no-default-browser-check',
      '--disable-extensions-file-access-check',
      '--ignore-certificate-errors'
    ]
  });

  const page = await browser.newPage();
  await applyHardening(page);
  return { browser, page };
}

module.exports = {
  launchStealthBrowser,
  applyHardening
};
