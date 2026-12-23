import { checkValue, type SessionId } from "@earendil-works/pi-roam/v1";
import { AgentConversation, SessionSummary } from "@earendil-works/pi-roam/v1/sessions";
import { useHeld, useWorkspace } from "@earendil-works/pi-roam/v1/web";
import { useMainConversation } from "@earendil-works/pi-roam/v1/web/sessions";
import {
	AttachDrop,
	type Quote,
	SessionComposer,
	type SessionComposerHandle,
	Transcript,
	TranscriptDock,
	useMarkRead,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { useCallback, useEffect, useRef, useState } from "react";
import s from "./chat.module.css";

type Props = { session: string; href: string; context: string };
const ACTIVITY = ["activity"] as const;
const NO_READ = [] as const;
const CONTEXT_LIMIT = 800;

// Only the selected session in an admitted dashboard. Never open a worker for a directory row.
export function Chat(props: Props) {
	return <SessionChat key={props.session} {...props} />;
}

function SessionChat({ session: id, href, context }: Props) {
	const session = id as SessionId;
	const main = useMainConversation(session);
	const conversation = main.kind === "ready" ? main.main : undefined;
	const feed = useHeld(AgentConversation, conversation ? { session, conversation } : undefined, NO_READ);
	const place = useWorkspace(session, ACTIVITY);
	const facts = place.kind === "ready" ? place.held.data.activity : undefined;
	const summary =
		!facts || checkValue(SessionSummary.schema, facts.summary) ? undefined : (facts.summary as SessionSummary);
	const composer = useRef<SessionComposerHandle>(null);
	const quote = useCallback((value: Quote) => composer.current?.quote(value), []);
	const pickModel = useCallback(() => composer.current?.pickModel(), []);
	const { onShown, error } = useMarkRead(session);
	const [open, setOpen] = useState(false);
	const previous = useRef<SessionSummary | null | undefined>(undefined);
	// Never send from an effect. Only reveal the native transcript on a new run or answer.
	useEffect(() => {
		if (place.kind !== "ready") return;
		const last = previous.current;
		if (
			(summary?.run === "busy" && last?.run !== "busy") ||
			(summary?.run === "failed" && last?.run === "busy") ||
			(last !== undefined && summary && summary.answeredAt > (last?.answeredAt ?? 0))
		)
			setOpen(true);
		previous.current = summary ?? null;
	}, [place.kind, summary]);

	const loading = main.kind === "loading" || (main.kind === "ready" && feed.kind === "loading");
	const readable = feed.kind === "ready" && !!feed.held.can.read;
	const writes = feed.kind === "ready" && !!feed.held.can.send;
	const preview = context.trim().slice(0, CONTEXT_LIMIT);
	return (
		<section className={s.chat} aria-label="Session chat" data-manolo-chat="">
			<div className={s.toolbar}>
				{readable && (
					<button type="button" className={s.action} aria-expanded={open} onClick={() => setOpen(!open)}>
						{open ? "Hide chat" : "Show chat"}
					</button>
				)}
				{summary?.run === "busy" && <span role="status">Working…</span>}
				<a className={s.link} href={href}>
					Open in Coding ↗
				</a>
			</div>
			{loading ? (
				<div className={s.note} role="status">
					Opening session…
				</div>
			) : !readable || !conversation ? (
				<div className={s.note} role="alert">
					Chat unavailable. Check this session in Coding.
				</div>
			) : (
				<AttachDrop to={composer}>
					<div className={s.column}>
						{open && (
							<div className={s.history}>
								{error && <div role="status">Couldn’t mark this conversation as read.</div>}
								<Transcript
									session={session}
									conversation={conversation}
									key={conversation}
									onQuote={writes ? quote : undefined}
									onPickModel={writes ? pickModel : undefined}
									onShown={onShown}
								/>
							</div>
						)}
						{writes ? (
							<TranscriptDock>
								{preview && (
									<details className={s.context} key={preview}>
										<summary>Page context</summary>
										<div className={s.preview}>{preview}</div>
										<div>If you send it, this text becomes part of the session transcript.</div>
										<button
											className={s.action}
											type="button"
											onClick={() => composer.current?.insert(`Manolo context: ${preview}\n`)}
										>
											Add context to draft
										</button>
									</details>
								)}
								<SessionComposer key={conversation} session={session} conversation={conversation} ref={composer} />
							</TranscriptDock>
						) : (
							<div className={s.note}>Read-only session</div>
						)}
					</div>
				</AttachDrop>
			)}
		</section>
	);
}
