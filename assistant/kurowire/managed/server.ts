import { defineFacet } from '@earendil-works/pi-roam/v1';
import { Http } from '@earendil-works/pi-roam/v1/server';
import grid from './engine-server.ts';
import { GridKind } from './contract.ts';

export default defineFacet((host, self) => {
  grid.setup(host, self);
  self.contribute(Http, { routes: {
    'GET /__manolo/health/manolo.kurowire': {
      public: true,
      handler: async () => ({ kind: 'json', value: { ok: GridKind.name === 'manolo.kurowire.grid' } }),
    },
  } });
});
