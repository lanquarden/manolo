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
import { createPortal } from "react-dom";
import { type Card, Feedback, labels, needsFollowUp } from "./requests.ts";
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
	history: HTMLDivElement | null;
	session: string;
	sessionName: string;
	main: boolean;
	focus: boolean;
	continueChat: () => void;
	href: string;
	onPending: (session: string, pending: boolean) => void;
};
const watched = ["generation"] as const;

export function RequestCard({ history, session, sessionName, main, continueChat, href, onPending, focus }: Props) {
	const workspace = session as WorkspaceId;
	const list = useThings(workspace, { kind: Feedback, from: "here" });
	const row = list.kind === "ready" ? list.rows[0] : undefined;
	const thing = row && idOf(Feedback, row);
	const hold = useThing(Feedback, workspace, thing, watched);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const access = held?.can.respondFeedback;
	const generation = held?.data.generation;
	const { overlap, error } = useAction(access);
	const write = useAction(access);
	const [snapshot, set] = useState<{
		card: Card | null;
		receipt: { question: string; choice: string; result?: string } | null;
		generation: number;
		access: typeof access;
	}>();
	useEffect(() => {
		if (!access || !generation) return;
		let active = true;
		void overlap(async (ctx) => {
			const card = await access.pending(ctx);
			return { card, receipt: card ? null : await access.receipt(ctx) };
		}).then((result) => {
			if (active) set(result.kind === "done" ? { ...result.value, generation, access } : undefined);
		});
		return () => {
			active = false;
		};
	}, [access, generation, overlap]);
	const current = snapshot && snapshot.access === access && snapshot.generation === generation ? snapshot : null;
	const card = current?.card;
	useEffect(() => {
		if (!card) return;
		if (focus) document.getElementById(`feedback-${session}`)?.scrollIntoView({ block: "center" });
		onPending(session, true);
		return () => onPending(session, false);
	}, [session, card, onPending, focus]);
	if (current?.receipt) {
		// Keep a single generation watcher per session, including receipt reads that
		// resume interrupted handoffs. Only the presentation moves to history.
		const receipt = (
			<article data-card={"receipt:"+session} className={s.card}>
				<a href={href}>
					Session feedback · <bdi>{sessionName}</bdi> ↗
				</a>
				<strong>
					Preference received: <bdi>{current.receipt.choice}</bdi>
				</strong>
				<small dir="auto">{current.receipt.question}</small>
				<small>This reply didn’t start a turn, change a model or approve a task.</small>
				{current.receipt.result && <small>{current.receipt.result}</small>}
				{main ? (
					<>
						{!current.receipt.result && <small>No linked handoff. Tell Manolo which task to prepare and ask it to read this preference.</small>}
						<button type="button" onClick={() => continueChat()}>
							Continue with Manolo
						</button>
					</>
				) : (
					<small>Follow up in the linked session if needed.</small>
				)}
			</article>
		);
		if (needsFollowUp(current.receipt.result)) return receipt;
		return history && createPortal(receipt, history);
	}
	if (error && !current) return <small role="alert">Couldn’t load feedback. Check session access and reload Today.</small>;
	if (!card || !access) return null;
	const respond = (index: number, custom?: string) =>
		void write.run((ctx) => access.respond({ id: card.id, index, ...(custom !== undefined && { custom }) }, ctx));
	return (
		<article data-card={"feedback:"+session+":"+card.id} data-present={focus?"":undefined} className={s.card} id={`feedback-${session}`} key={card.id}>
			<a href={href}>
				Session feedback · <bdi>{sessionName}</bdi> ↗
			</a>
			<strong dir="auto">{card.question}</strong>
			<small>Your choice is shared with this session’s agent. {card.handoff && "A matching choice prepares drafts for review. "}It won’t start work or grant permission.</small>
			<div>
				{card.choices.map((choice, i) => (
					<button key={i} type="button" disabled={write.pending} onClick={() => respond(i)}>
						Reply: <bdi>{choice}</bdi>
					</button>
				))}
			</div>
			<details>
				<summary>Other — write my own answer</summary>
				<form onSubmit={(event) => {
					event.preventDefault();
					respond(-1, String(new FormData(event.currentTarget).get("answer")));
				}}>
					<input aria-label="Your preference" name="answer" required maxLength={400} pattern=".*\S.*" />
					<button disabled={write.pending}>Send preference</button>
				</form>
			</details>
			<button type="button" disabled={write.pending} onClick={() => respond(-1)}>
				Dismiss without answering
			</button>
			{write.error && <small role="alert">Couldn’t record feedback. Check the session and try again.</small>}
		</article>
	);
}
