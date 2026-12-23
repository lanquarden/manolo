import { type FacetSelf, idOf, Translations, type WorkspaceId } from "@earendil-works/pi-roam/v1";
import {
	ForumIcon,
	type MakeProps,
	RowNote,
	thingPage,
	useAction,
	useMakeState,
	useThing,
	useThings,
} from "@earendil-works/pi-roam/v1/web";
import { useEffect, useState } from "react";
import { type Card, Feedback, labels } from "./requests.ts";
import s from "./requests.module.css";

function Note() {
	return (
		<RowNote>
			Session only. Allow this session’s agent to ask a question in Manolo and read your choice. Answers can appear in
			the session transcript. Removing this setting clears the inbox, not the transcript.
		</RowNote>
	);
}
function Make({ onState }: MakeProps<Record<string, never>>) {
	useMakeState(onState, () => ({ kind: "ready", input: {} }), []);
	return <Note />;
}
export function registerRequestViews(self: FacetSelf) {
	self.contribute(Translations, labels.translations);
	thingPage(self, Feedback, {
		title: labels.message("title"),
		icon: ForumIcon,
		views: [],
		configuration: true,
		make: { component: Make },
		settings: { component: Note },
	});
}

type Props = {
	session: string;
	sessionName: string;
	href: string;
	onPending: (session: string, pending: boolean) => void;
};
const watched = ["generation"] as const;

export function RequestCard({ session, sessionName, href, onPending }: Props) {
	const workspace = session as WorkspaceId;
	const list = useThings(workspace, { kind: Feedback, from: "here" });
	const row = list.kind === "ready" ? list.rows[0] : undefined;
	const thing = row && idOf(Feedback, row);
	const hold = useThing(Feedback, workspace, thing, watched);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const access = held?.can.respondFeedback;
	const generation = held?.data.generation;
	const { overlap } = useAction(access);
	const write = useAction(access);
	const [snapshot, set] = useState<{ card: Card; generation: number; access: typeof access }>();
	useEffect(() => {
		if (!access || !generation) return;
		let active = true;
		void overlap((ctx) => access.pending(ctx)).then((result) => {
			if (active) set(result.kind === "done" && result.value ? { card: result.value, generation, access } : undefined);
		});
		return () => {
			active = false;
		};
	}, [access, generation, overlap]);
	const card = snapshot && snapshot.access === access && snapshot.generation === generation ? snapshot.card : null;
	useEffect(() => {
		if (!card) return;
		onPending(session, true);
		return () => onPending(session, false);
	}, [session, card, onPending]);
	if (!card || !access) return null;
	const respond = (index: number) => void write.run((ctx) => access.respond({ id: card.id, index }, ctx));
	return (
		<article className={s.card} key={card.id}>
			<a href={href}>
				Session feedback · <bdi>{sessionName}</bdi> ↗
			</a>
			<strong dir="auto">{card.question}</strong>
			<small>Your choice is shared with this session’s agent. It doesn’t authorize an action.</small>
			<div>
				{card.choices.map((choice, i) => (
					<button key={i} type="button" disabled={write.pending} onClick={() => respond(i)}>
						Reply: <bdi>{choice}</bdi>
					</button>
				))}
			</div>
			<button type="button" disabled={write.pending} onClick={() => respond(-1)}>
				Dismiss without answering
			</button>
			{write.error && <small role="alert">Couldn’t record feedback. Check the session and try again.</small>}
		</article>
	);
}
