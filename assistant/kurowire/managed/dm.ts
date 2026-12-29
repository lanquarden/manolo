import { bool, int, method, obj, oneOf, Server, Session, SessionId, str } from '@earendil-works/pi-roam/v1';
import { InputAuthor } from '@earendil-works/pi-roam/v1/harness';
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
    native: method(
      obj({
        author: InputAuthor,
        text: str({ min: 1, max: 1000000 }),
        requestId: str({ min: 1, max: 200 }),
        whenBusy: oneOf('steer', 'followUp'),
      }),
    ),
    ready: method(obj({ cursor: int(), requireSeal: bool() }), bool()),
    submit: method(obj({ requestId: str(), name: str(), cursor: int(), text: str() })),
    settled: method(obj({ requestId: str(), name: str(), cursor: int() }), int()),
  },
});
