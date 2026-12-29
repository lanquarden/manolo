import { defineFacet } from '@earendil-works/pi-roam/v1';
import grid from './engine-web.tsx';
import today from './today/web.tsx';

export default defineFacet((host, self) => {
  grid.setup(host, self);
  today.setup(host, self);
});
