import { bool, int, method, obj, Server, Session, SessionId, str } from '@earendil-works/pi-roam/v1';
import { kurowirePlugin } from './plugin.ts';

// Neither the browser nor an agent supplies routing data. The owner approves a
// snapshot of an independently provisioned destination and instruction text.
export const PersonalDM = kurowirePlugin.remote('personal-dm', {
  version: 1,
  params: {},
  hostAddress: () => Server(),
  admission: obj({}),
  methods: {
    review: method(obj({}), obj({ description: str(), digest: str(), active: bool() })),
    confirm: method(obj({ digest: str() })),
    revoke: method(obj({})),
  },
});
export const DMFence = kurowirePlugin.remote('dm-fence', {
  version: 1,
  params: { session: SessionId },
  hostAddress: ({ session }) => Session({ session }),
  admission: obj({}),
  methods: {
    seal: method(obj({})),
    ready: method(obj({ cursor: int(), requireSeal: bool() }), bool()),
    submit: method(obj({ requestId: str(), name: str(), cursor: int(), text: str() })),
    settled: method(obj({ requestId: str(), name: str(), cursor: int() }), int()),
  },
});
