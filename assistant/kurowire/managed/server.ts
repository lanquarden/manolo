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
      handler: async () => ({ kind: 'json', value: { ok: GridKind.name === 'manolo.kurowire.grid' } }),
    },
  } });
});
