import { type Ctx, defineFacet, forbidden, type PiRoamPrincipal, type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { admitOwner, ServerRuntime } from "@earendil-works/pi-roam/v1/server";
import { SessionControl } from "@earendil-works/pi-roam/v1/sessions";
import { Home, type HomeAction } from "./contract.ts";
import { home } from "./work.ts";

export default defineFacet((host) => {
	host.serve(Home, (_params, _principal, _admitted, self) => {
		const runtime = self.registry(ServerRuntime);
		function request(ctx: Ctx<PiRoamPrincipal>, action?: HomeAction) {
			if (ctx.principal?.kind !== "person" || !ctx.principal.signIn) throw forbidden("Sign in to Home");
			return home({
				dir: "/manolo-home",
				owner: ctx.principal.person,
				// One entry deliberately: an older answer is not proof of the latest checkpoint.
				observe: session => runtime.value.host.root(async root =>
					(await root.get(SessionControl, { session: session as SessionId })).answer({ entries: 1 }, root),
					withAbortSignal(AbortSignal.timeout(8000), ctx)),
			}, action);
		}
		return { read: ctx => request(ctx), mutate: (action, ctx) => request(ctx, action) };
	}, { admit: admitOwner });
});
