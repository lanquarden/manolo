// Seeds a home owner's display name through the owner's own Person.renamePerson.
import { userInfo } from "node:os";
import { BACKGROUND_CONTEXT, Me, Person, createHost, webSocketLink, withAbortSignal } from "@earendil-works/pi-roam/v1";

const MAX_NAME = 200;

/** The same default PeopleWrites.ensureOwner gives a new owner in stock Roam. */
export function defaultOwnerName() {
  const user = userInfo().username;
  return user === "" ? "Owner" : `${user[0].toUpperCase()}${user.slice(1)}`;
}

export function validOwnerName(name) {
  return typeof name === "string"
    && [...name].length >= 1 && [...name].length <= MAX_NAME
    && name.trim() === name
    && !/[\u0000-\u001f\u007f]/.test(name);
}

/**
 * Renames the connected owner only while their current name is still
 * defaultName, so it never overwrites a name the person chose later.
 * Resolves to the observed name after the optional rename.
 */
export async function applyOwnerName({ port, token, name, defaultName = defaultOwnerName(), timeoutMs = 20000 }) {
  if (!validOwnerName(name)) throw new Error("invalid owner display name");
  const signal = AbortSignal.timeout(timeoutMs);
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const host = createHost({ onError: () => {} });
  const socket = new WebSocket(`ws://127.0.0.1:${port}/chord`, ["pi-roam", `pi.token.${token}`]);
  try {
    host.connect(webSocketLink(socket), { principal: { kind: "server" } }, context);
    await host.load([], context);
    const me = await host.get(Me, {}, context);
    const self = me.me.value;
    if (self.kind !== "person") throw new Error("owner session is not a person");
    const person = await host.get(Person, { person: self.person }, context);
    const current = person.info.value.name;
    if (current !== defaultName || current === name) return { changed: false, name: current };
    if (!person.renamePerson) throw new Error("owner rename unavailable");
    await person.renamePerson({ name }, context);
    return { changed: true, name };
  } finally {
    await host.close(BACKGROUND_CONTEXT).catch(() => {});
    try {
      socket.close();
    } catch {}
  }
}
