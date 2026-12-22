import { readFileSync } from 'node:fs';
import type { Hono } from 'hono';
import { openapi } from './openapi.ts';

const assets = new URL('.', import.meta.resolve('swagger-ui-dist/package.json'));
const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Etchd Profile Service — Swagger UI</title>
<link rel="stylesheet" href="/docs/swagger-ui.css"></head>
<body><div id="swagger-ui"></div>
<script src="/docs/swagger-ui-bundle.js"></script>
<script src="/docs/swagger-ui-standalone-preset.js"></script><script src="/docs/init.js"></script></body></html>`;

export function mountDocs(app: Hono<{ Variables: { identityId: string } }>) {
  app.get('/', (c) => c.redirect('/docs'));
  app.get('/docs', (c) => c.html(html));
  app.get('/docs/', (c) => c.redirect('/docs'));
  app.get('/openapi.json', (c) => c.json(openapi));
  app.get('/docs/swagger-ui.css', (c) => c.body(readFileSync(new URL('swagger-ui.css', assets), 'utf8'), 200, { 'Content-Type': 'text/css' }));
  app.get('/docs/swagger-ui-bundle.js', (c) => c.body(readFileSync(new URL('swagger-ui-bundle.js', assets), 'utf8'), 200, { 'Content-Type': 'application/javascript' }));
  app.get('/docs/swagger-ui-standalone-preset.js', (c) => c.body(readFileSync(new URL('swagger-ui-standalone-preset.js', assets), 'utf8'), 200, { 'Content-Type': 'application/javascript' }));
  app.get('/docs/init.js', (c) => c.body(
    'SwaggerUIBundle({url:"/openapi.json",dom_id:"#swagger-ui",deepLinking:true,validatorUrl:null,presets:[SwaggerUIBundle.presets.apis,SwaggerUIStandalonePreset],layout:"StandaloneLayout"});',
    200, { 'Content-Type': 'application/javascript' },
  ));
}
