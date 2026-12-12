import assert from 'node:assert/strict';
import { it } from 'node:test';
import { chromium } from 'playwright';
import { READ, testApp } from '../packages/worker/test/harness.ts';

it('loads the MCP resource in a sandbox and refreshes event and trace views through the host', async () => {
  const t = testApp();
  const resource = await t.json<{ result: { contents: { text: string }[] } }>('POST', '/mcp', {
    key: READ,
    body: {
      jsonrpc: '2.0',
      id: 1,
      method: 'resources/read',
      params: { uri: 'ui://dataflare/onboarding.html' },
    },
  });
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.setContent(`<iframe sandbox="allow-scripts" width="640" height="400"></iframe>
    <script>
    window.addEventListener('message',e=>{
      const m=e.data;
      const send=data=>e.source.postMessage({jsonrpc:'2.0',...data},'*');
      if(m.method==='ui/initialize')send({id:m.id,result:{}});
      if(m.method==='ui/notifications/initialized')send({method:'ui/notifications/tool-result',params:{
        structuredContent:{project:'test',stage:'staging',events:[{event:'<img src=x>',count:3,lastSeen:0}],received:true}
      }});
      if(m.method==='tools/call'){
        document.title=m.params.name;
        send({id:m.id,result:{structuredContent:{project:'test',stage:'staging',received:true,delivery:'confirmed',
          routes:[{route:'health',requests:12,errors:1,latencyMs:{median:12,p99:42},sample:{'http.response.status_code':503}}]}}});
      }
    });
    </script>`);
    await page.locator('iframe').evaluate((frame, doc) => {
      (frame as HTMLIFrameElement).srcdoc = doc;
    }, resource.result.contents[0]!.text);
    const app = page.frameLocator('iframe');
    await app.getByText('<img src=x>').waitFor({ timeout: 5000 });
    assert.equal(await app.locator('img').count(), 0);
    await app.getByRole('button', { name: 'Refresh' }).click();
    await app.getByText('503').waitFor({ timeout: 5000 });
    assert.equal(await page.title(), 'verify_events');
    await app.getByRole('button', { name: 'Refresh' }).click();
    await page.waitForFunction(() => document.title === 'verify_trace_project');
    assert.match(await app.locator('#status').innerText(), /Delivery confirmed/);
  } finally {
    await browser.close();
  }
});
