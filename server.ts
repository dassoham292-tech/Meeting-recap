import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { createApp } from './server/app.ts';
import { loadConfig } from './server/config.ts';
import { createDatabaseStore } from './server/db.ts';
import { cleanupAbandonedAudio } from './server/pipeline.ts';

async function startServer() {
  const config = loadConfig();
  await fs.promises.mkdir(config.uploadDir, { recursive: true });

  const db = createDatabaseStore({
    databaseUrl: config.databaseUrl,
    sqlitePath: config.sqlitePath,
  });
  await db.init();

  // Run initial 24-hour cleanup of stale/abandoned recording chunks and schedule hourly
  await cleanupAbandonedAudio(db, config).catch((err) => {
    console.warn('[cleanup] Initial audio cleanup warning:', err);
  });
  const cleanupTimer = setInterval(() => {
    void cleanupAbandonedAudio(db, config).catch(() => undefined);
  }, 60 * 60 * 1000);
  cleanupTimer.unref();

  const app = createApp(db, config);

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`Meeting Recap listening on http://0.0.0.0:${port} (db: ${db.driver}, mock: ${config.mockMode})`);
  });
}

void startServer();
