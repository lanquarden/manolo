import { arr, bool, method, obj, oneOf, plugin, Server, str } from '@earendil-works/pi-roam/v1';
export const trial = plugin('manolo.secrets-trial');
const ref = str({ min: 43, max: 43 });
const ticket = str({ min: 36, max: 36 });
const effective = { policy: oneOf('Allow', 'Ask', 'Deny'), source: oneOf('item', 'vault', 'fallback') };
const list = obj({ revision: ref, choices: arr(obj({ name: str(), ref, item: bool(), ...effective })) });
export const Secrets = trial.remote('settings', {
  version: 1, params: {}, hostAddress: () => Server(), admission: obj({}),
  methods: {
    list: method(obj({}), list),
    preview: method(obj({ ref, revision: ref, policy: oneOf('Allow', 'Ask', 'Deny', 'Inherit') }),
      obj({ ticket, before: obj(effective), after: obj(effective),
        affected: arr(obj({ name: str(), ref, before: str(), after: str(), from: str(), to: str() })) })),
    commit: method(obj({ ticket }), obj({ status: oneOf('saved') })),
  },
});
