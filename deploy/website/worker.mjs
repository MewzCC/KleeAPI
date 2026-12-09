import { createSiteServer } from './server.mjs';
import { loadLocalConfig } from './watchdog.mjs';

try {
  const index = process.argv.indexOf('--config');
  if (index < 0 || !process.argv[index + 1]) throw Error('Missing local configuration');
  const config = await loadLocalConfig(process.argv[index + 1]);
  const site = createSiteServer({ gateway: config.gateway, keyFile: config.keyFile });
  site.server.once('error', () => {
    console.error('Site bridge could not listen on its configured loopback port.');
    process.exitCode = 1;
    void site.close();
  });
  site.server.listen(config.port, '127.0.0.1', () => { void site.refresh(); });
  let closing = false;
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => {
    if (!closing) { closing = true; void site.close(); }
  });
} catch { console.error('Site bridge startup failed; check the local service configuration.'); process.exitCode = 1; }
