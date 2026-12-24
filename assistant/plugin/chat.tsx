import { type SessionId } from "@earendil-works/pi-roam/v1";
import { AgentConversation, ConversationChoice } from "@earendil-works/pi-roam/v1/sessions";
import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { useMainConversation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import { Transcript, useMarkRead } from "@earendil-works/pi-roam/v1/web/transcript";
import { useRef, useState } from "react";
import { routePrompt, type ReminderDraft } from "./prompt.ts";
import type { TaskSummary } from "./supervision.ts";
import s from "./chat.module.css";
const none = [] as const,
	fields = ["model", "archived"] as const;
export type Destination = Pick<TaskSummary, "id" | "revision" | "title">;
type Props = {
	active: boolean;
	reports: () => void;
	session: string;
	href: string;
	busy: boolean;
	setup: () => Promise<boolean>;
	task: (title: string, brief: string) => void;
	remind: (draft: ReminderDraft) => void;
	target?: Destination;
	cancel: () => void;
	steer: (text: string, requestId: string) => Promise<boolean>;
	onChat: () => void;
};
export function Chat(props: Props) {
	const [draft, set] = useState("");
	const [note, tell] = useState("");
	const [open, expand] = useState(false);
	const key = useRef("");
	const steerKey = useRef("");
	const pending = useRef(false);
	const [guidance, update] = useState({ id: "", value: "" });
	const instruction = guidance.id === props.target?.id ? guidance.value : "";
	const change = (value: string) => update({ id: props.target?.id ?? "", value });
	const text = props.target ? instruction : draft;

	if (!props.active) return null;
	const session = props.session as SessionId;
	return (
		<section className={s.chat} data-manolo-chat="" aria-label="Ask Manolo">
			{props.target && (
				<div className={s.toolbar}>
					<strong>Steer · {props.target.title}</strong>
					<span>Sending can start a paid turn.</span>
					<button
						className={s.action}
						disabled={props.busy}
						onClick={() => {
							change("");
							props.cancel();
						}}
					>
						Cancel
					</button>
				</div>
			)}
			{session && !props.target ? (
				<Connected session={session} open={open} expand={expand} href={props.href} form={form} />
			) : (
				form()
			)}
			{!props.target && note && (
				<div role="status" className={s.note}>
					{note}
				</div>
			)}
		</section>
	);
	function form(send?: (text: string, key: string) => Promise<boolean>, waiting = false) {
		const busy = props.busy || waiting;
		async function submit() {
			if (!text.trim() || pending.current || busy) return;
			pending.current = true;
			tell("");
			try {
				const raw = text.trim();
				if (props.target) {
					if (await props.steer(raw, (steerKey.current ||= crypto.randomUUID()))) {
						change("");
						steerKey.current = "";
						props.cancel();
					}
					return;
				}
				if (/^(?:(?:show|read|view)(?: me)?(?: the| my)? )?(?:latest )?(?:task )?reports?[.!?]?$/i.test(raw)) {
					expand(false);
					props.reports();
					set("");
					return;
				}
				const intent = routePrompt(raw);
				if (intent.kind === "task") {
					expand(false);
					props.task(intent.title, intent.brief);
				} else if (intent.kind === "reminder") {
					expand(false);
					props.remind(intent.draft);
				} else if (!session) {
					if (await props.setup()) tell("Your private conversation is ready. Check the model, then send your draft.");
					return;
				} else if (!send) {
					tell("Choose a model to send this message.");
					return;
				} else {
					const ok = await send(raw, (key.current ||= crypto.randomUUID()));
					if (!ok) {
						tell("Could not confirm delivery. Check Coding before trying again.");
						return;
					}
					expand(true);
					props.onChat();
				}
				set("");
				key.current = "";
			} finally {
				pending.current = false;
			}
		}
		return (
			<form
				className={s.input}
				onSubmit={(e) => {
					e.preventDefault();
					void submit();
				}}
			>
				<textarea
					rows={2}
					maxLength={8000}
					aria-label="Message"
					placeholder={props.target ? "What should change?" : "Ask me anything, plan a task, or set a reminder…"}
					value={text}
					readOnly={busy}
					onChange={(e) => {
						(props.target ? steerKey : key).current = "";
						tell("");
						(props.target ? change : set)(e.target.value);
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
							e.preventDefault();
							e.currentTarget.form?.requestSubmit();
						}
					}}
				/>
				<button className={s.send} aria-label={props.target ? "Send guidance" : "Send"} disabled={busy || !text.trim()}>
					{props.target ? "Send guidance" : "↑"}
				</button>
			</form>
		);
	}
}
function Connected({
	session,
	open,
	expand,
	href,
	form,
}: {
	session: SessionId;
	open: boolean;
	expand: (v: boolean) => void;
	href: string;
	form: (send?: (text: string, key: string) => Promise<boolean>, waiting?: boolean) => React.ReactNode;
}) {
	const main = useMainConversation(session),
		conversation = main.kind === "ready" ? main.main : undefined;
	const params = conversation ? { session, conversation } : undefined;
	const choice = useHeld(ConversationChoice, params, fields);
	const model = choice.kind === "ready" ? choice.held.data.model : null;
	const agent = useSessionAgent(session, none);
	const config = agent.kind === "ready" ? agent.held.can.configure : undefined;
	const offered = useSessionModels(session, "own");
	const save = useAction(config);
	const feed = useHeld(AgentConversation, params, none);
	const access = feed.kind === "ready" ? feed.held.can.send : undefined;
	const write = useAction(access);
	const { onShown } = useMarkRead(session);
	return (
		<>
			{open && conversation && feed.kind === "ready" && feed.held.can.read && (
				<div className={s.history}>
					<Transcript session={session} conversation={conversation} onShown={onShown} />
				</div>
			)}
			{form(
				access && model && choice.kind === "ready" && !choice.held.data.archived
					? async (text, requestId) => {
							const result = await write.run((ctx) =>
								access.submit({ parts: [text], requestId, whenBusy: "followUp" }, ctx),
							);
							return result.kind === "done";
						}
					: undefined,
				save.pending ||
					write.pending ||
					feed.kind === "loading" ||
					main.kind === "loading" ||
					choice.kind === "loading",
			)}
			<div className={s.toolbar}>
				<button type="button" className={s.action} aria-expanded={open} onClick={() => expand(!open)}>
					{open ? "Hide chat" : "Show chat"}
				</button>
				<ModelPicker
					models={offered.kind === "ready" ? offered.rows : undefined}
					value={model}
					variant="ghost"
					onChange={
						config && conversation
							? (next) => void save.run((ctx) => config.setModel({ conversation, model: next }, ctx))
							: undefined
					}
				/>
				<a className={s.link} href={href}>
					Coding ↗
				</a>
			</div>
			{save.error && (
				<div role="alert" className={s.note}>
					Model change failed. Check Coding.
				</div>
			)}
		</>
	);
}
