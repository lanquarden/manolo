import { bool, method, obj, Server, str } from '@earendil-works/pi-roam/v1';
import { kurowirePlugin } from './plugin.ts';

// A lookup key only. No person, browser or worker controls delivery parameters.
const route = str({ min: 1, max: 80 });
export const Discord = kurowirePlugin.remote('discord-consent', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    review: method(obj({ route }), obj({ description: str(), digest: str(), active: bool() })),
    confirm: method(obj({ route, digest: str() })),
    revoke: method(obj({ route })),
  },
});
