import { AuditReceipts } from './audit-receipts.ts';
import { serveLifecycle } from "./lifecycle-server.ts";
import { serveDiscord } from "./discord-server.ts";
import { serveDecisions } from "./decision-server.ts";
import { serveStatus } from './broker-server.ts';
import { servePersonalDM } from './dm-server.ts';
import { serveCoordination } from './coordination-server.ts';
import { defineFacet } from '@earendil-works/pi-roam/v1';
import { Http } from '@earendil-works/pi-roam/v1/server';
import grid from './engine-server.ts';
import { GridKind } from './contract.ts';

export default defineFacet((host, self) => {
  grid.setup(host, self);
  serveDecisions(host);
  serveLifecycle(host);
  serveCoordination(host);
  servePersonalDM(host);
  serveDiscord(host);
  serveStatus(host);
  self.contribute(Http, { routes: {
    'GET /__manolo/health/manolo.kurowire': {
      public: true,
      handler: async (_, ctx) => {
        let ok = GridKind.name === 'manolo.kurowire.grid';
        if (process.env.MANOLO_AUDITOR_V1 === 'enabled') {
          try {
            // Require activation, not any receipt, principal or grant.
            await ctx.get(AuditReceipts, {}, { readyTimeout: 2500 });
          } catch {
            ok = false;
          }
        }
        return { kind: 'json', value: { ok } };
      },
    },
  } });
});
