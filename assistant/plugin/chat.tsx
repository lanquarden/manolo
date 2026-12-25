import { type SessionId, withAbortSignal } from "@earendil-works/pi-roam/v1";
import { AgentConversation, ConversationChoice, type SendPart } from "@earendil-works/pi-roam/v1/sessions";
import { useAction, useHeld, useRegistry } from "@earendil-works/pi-roam/v1/web";
import { useMainConversation, useSessionAgent } from "@earendil-works/pi-roam/v1/web/sessions";
import { ModelPicker, useSessionModels } from "@earendil-works/pi-roam/v1/web/providers";
import {
	type AttacherProps,
	type AttachReport,
	ComposerParts,
	Transcript,
	useMarkRead,
} from "@earendil-works/pi-roam/v1/web/transcript";
import { type ClipboardEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { clipboardFiles, clipboardImage, MAX_IMAGES } from "./clipboard.ts";
import { ClipboardChat, type GuidanceImages } from "./contract.ts";
import { routePrompt, type ReminderDraft } from "./prompt.ts";
import type { TaskSummary } from "./supervision.ts";
import s from "./chat.module.css";
const none = [] as const,
	fields = ["model", "archived"] as const;
type ImageDraft = { id: string; file: File };
type Send = (text: string, key: string, images: readonly ImageDraft[]) => Promise<string | undefined>;
const uncertain = "Could not confirm delivery. Check Coding before trying again.";
export type Destination = Pick<TaskSummary, "id" | "revision" | "title" | "session">;
type Props = {
	active: boolean;
	reports: () => void;
	session: string;
	href: string;
	busy: boolean;
	setup: (first?: { text: string; requestId: string }, images?: boolean) => Promise<boolean>;
	task: (title: string, brief: string, requestId: string) => Promise<boolean>;
	remind: (draft: ReminderDraft) => void;
	target?: Destination;
	cancel: () => void;
	steer: (text: string, requestId: string, images?: GuidanceImages) => Promise<boolean>;
	onChat: () => void;
};
// Keep the coordinator draft mounted; task drafts and upload receipts never move between destinations.
export function Chat(props: Props) {
	return (
		<>
			<Composer {...props} target={undefined} active={props.active && !props.target} />
			{props.target && <Composer key={props.target.id} {...props} session={props.target.session} />}
		</>
	);
}
function Composer(props: Props) {
	const [text, set] = useState("");
	const [note, tell] = useState("");
	const [pasteNote, tellPaste] = useState("");
	const [images, setImages] = useState<ImageDraft[]>([]);
	const [sending, setSending] = useState(false);
	const [validating, setValidating] = useState(false);
	const reading = useRef(false);
	// Reuse successful uploads on retry, even after changing tabs. They belong only to this destination.
	const uploads = useRef(new Map<string, { destination: string; part: SendPart }>());
	const [open, expand] = useState(false);
	const key = useRef("");
	const pending = useRef(false);

	if (!props.active) return null;
	const session = props.session as SessionId;
	return (
		<section className={s.chat} data-manolo-chat="" aria-label="Ask Manolo">
			{props.target && (
				<div className={s.toolbar}>
					<strong>Steer · {props.target.title}</strong>
					<span>Sending can start a paid turn.</span>
					<button className={s.action} disabled={props.busy || sending} onClick={props.cancel}>
						Cancel
					</button>
				</div>
			)}
			{session && (!props.target || images.length > 0) ? (
				<Connected
					session={session}
					target={props.target}
					steer={props.steer}
					open={open}
					expand={expand}
					href={props.href}
					form={form}
					images={images.length > 0}
					sending={sending}
					uploads={uploads.current}
				/>
			) : (
				form()
			)}
			{pasteNote && (
				<div role="status" className={s.note}>
					{pasteNote}
				</div>
			)}
			{note && (
				<div role="status" className={s.note}>
					{note}
				</div>
			)}
		</section>
	);
	function form(send?: Send, waiting = false, preparingImages = false) {
		const busy = props.busy || waiting || sending;
		const pictures = images;
		const hasMessage = !!text.trim() || pictures.length > 0;
		const sendDisabled = busy || validating || preparingImages || !hasMessage;
		async function paste(e: ClipboardEvent<HTMLTextAreaElement>) {
			const files = clipboardFiles(e.clipboardData);
			if (!files.length) return; // Let the browser handle ordinary text, selection, and undo.
			if (!e.clipboardData.getData("text/plain")) e.preventDefault();
			if (props.busy || pending.current || reading.current) {
				tellPaste("Wait for the current action to finish, then paste images again.");
				return;
			}
			const available = MAX_IMAGES - images.length;
			reading.current = true;
			setValidating(true);
			tellPaste("");
			const accepted: ImageDraft[] = [];
			const errors = new Set<string>();
			try {
				// Bound work per paste; never decode an unlimited set of clipboard files.
				if (files.length > available) errors.add(`You can attach up to ${MAX_IMAGES} images per message.`);
				for (const file of files.slice(0, available)) {
					const id = crypto.randomUUID();
					const checked = await clipboardImage(file, id, async (source) => {
						const url = URL.createObjectURL(source);
						try {
							const image = new Image();
							image.src = url;
							await image.decode();
						} finally {
							URL.revokeObjectURL(url);
						}
					});
					if (checked.error) errors.add(checked.error);
					else accepted.push({ id, file: checked.file });
				}
				if (accepted.length) {
					setImages((before) => [...before, ...accepted]);
					key.current = "";
					tell("");
				}
				tellPaste([...errors].join(" "));
			} finally {
				reading.current = false;
				setValidating(false);
			}
		}
		async function submit() {
			if (sendDisabled || pending.current || reading.current) return;
			pending.current = true;
			setSending(true);
			tell("");
			try {
				const raw = text.trim();
				if (props.target) {
					const id = (key.current ||= crypto.randomUUID());
					if (pictures.length) {
						if (!send) return tell("Check the task model in Coding before sending images.");
						const failure = await send(raw, id, pictures);
						if (failure) return tell(failure);
					} else if (!(await props.steer(raw, id))) return;
					props.cancel();
					return;
				}
				if (
					!pictures.length &&
					/^(?:(?:show|read|view)(?: me)?(?: the| my)? )?(?:latest )?(?:task )?reports?[.!?]?$/i.test(raw)
				) {
					expand(false);
					props.reports();
					set("");
					return;
				}
				const intent = pictures.length ? { kind: "chat" as const } : routePrompt(raw);
				if (intent.kind === "task") {
					expand(false);
					if (!(await props.task(intent.title, text, (key.current ||= crypto.randomUUID())))) return;
				} else if (intent.kind === "reminder") {
					expand(false);
					props.remind(intent.draft);
				} else if (!session) {
					if (pictures.length) {
						if (await props.setup(undefined, true))
							tell("Your private conversation is ready. Send your retained image draft when ready.");
						return;
					}
					if (!(await props.setup({ text, requestId: (key.current ||= crypto.randomUUID()) }))) return tell(uncertain);
					expand(true);
					props.onChat();
				} else if (!send) {
					tell("No active model. Check the available providers in Coding.");
					return;
				} else {
					const failure = await send(raw, (key.current ||= crypto.randomUUID()), pictures);
					if (failure) {
						tell(failure);
						return;
					}
					expand(true);
					props.onChat();
				}
				set("");
				setImages([]);
				uploads.current.clear();
				tellPaste("");
				key.current = "";
			} catch {
				tell(uncertain);
			} finally {
				pending.current = false;
				setSending(false);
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
				{pictures.length > 0 && (
					<ul className={s.previews} aria-label="Pasted images">
						{pictures.map(({ id, file }, index) => (
							<Preview
								key={id}
								file={file}
								index={index}
								disabled={busy || validating}
								remove={() => {
									setImages((before) => before.filter((image) => image.id !== id));
									uploads.current.delete(id);
									key.current = "";
									tell("");
									tellPaste("");
								}}
							/>
						))}
					</ul>
				)}
				<div className={s.field}>
					<textarea
						rows={2}
						maxLength={8000}
						aria-label="Message"
						placeholder={props.target ? "What should change?" : "Ask me anything, plan a task, or set a reminder…"}
						value={text}
						readOnly={props.busy || sending}
						onPaste={(e) => void paste(e)}
						onChange={(e) => {
							key.current = "";
							tell("");
							set(e.target.value);
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
								e.preventDefault();
								e.currentTarget.form?.requestSubmit();
							}
						}}
					/>
					<button className={s.send} aria-label={props.target ? "Send guidance" : "Send"} disabled={sendDisabled}>
						{props.target ? "Send guidance" : "↑"}
					</button>
				</div>
				{sending && pictures.length > 0 && <span role="status">Sending images…</span>}
			</form>
		);
	}
}
function Preview({
	file,
	index,
	disabled,
	remove,
}: {
	file: File;
	index: number;
	disabled: boolean;
	remove: () => void;
}) {
	const [src, setSrc] = useState("");
	useEffect(() => {
		const url = URL.createObjectURL(file);
		setSrc(url);
		return () => URL.revokeObjectURL(url);
	}, [file]);
	return (
		<li>
			{src && <img src={src} alt={`Pasted image ${index + 1}`} />}
			<button
				type="button"
				className={s.remove}
				aria-label={`Remove image ${index + 1}`}
				disabled={disabled}
				onClick={remove}
			>
				×
			</button>
		</li>
	);
}
function Connected({
	target,
	steer,
	session,
	open,
	expand,
	href,
	form,
	images,
	sending,
	uploads,
}: {
	target?: Destination;
	steer: Props["steer"];
	session: SessionId;
	open: boolean;
	expand: (v: boolean) => void;
	href: string;
	form: (send?: Send, waiting?: boolean, preparingImages?: boolean) => React.ReactNode;
	images: boolean;
	sending: boolean;
	uploads: Map<string, { destination: string; part: SendPart }>;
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
	const where = useMemo(
		() => (conversation ? { workspace: session, session, conversation } : undefined),
		[session, conversation],
	);
	const parts = useRegistry(ComposerParts);
	// Roam's public ComposerParts registry; reuse its stock, permission-checked uploader.
	const NativeFiles = parts?.get("pi.files.attach")?.value;
	const [reported, setReported] = useState<{
		where: typeof where;
		report: AttachReport;
	}>();
	const onReport = useCallback<AttacherProps["report"]>((report) => setReported({ where, report }), [where]);
	const attachment =
		images && where && NativeFiles?.slot === "attach" && reported?.where === where ? reported.report : undefined;
	const preflight = useHeld(ClipboardChat, images ? {} : undefined, none);
	const check = useAction(preflight.kind === "ready" ? preflight.held : undefined);
	const inFlight = useRef<AbortController | null>(null);
	useLayoutEffect(() => () => inFlight.current?.abort(), [where, model?.provider, model?.model]);
	const isWaiting =
		save.pending || write.pending || feed.kind === "loading" || main.kind === "loading" || choice.kind === "loading";
	const send =
		access && model && choice.kind === "ready" && !choice.held.data.archived && conversation
			? async (text: string, requestId: string, pictures: readonly ImageDraft[]) => {
					// A stock slash template can rewrite the words/mentions. Image prompts are literal chat.
					const parts: SendPart[] = !text ? [] : [pictures.length && text.startsWith("/") ? `Message:\n${text}` : text];
					const controller = new AbortController();
					inFlight.current = controller;
					const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
					try {
						if (pictures.length) {
							if (preflight.kind !== "ready")
								return "Could not check the model’s image support. Try again or check Coding.";
							const verify = async () => {
								const checked = await check.run((ctx) =>
									preflight.held.plain.check(
										{
											session,
											conversation,
											model,
											...(target ? { task: { id: target.id, revision: target.revision } } : {}),
										},
										withAbortSignal(signal, ctx),
									),
								);
								if (checked.kind !== "done" || checked.value === "unavailable")
									return "Could not check the model’s image support. Try again or check Coding.";
								if (checked.value === "textOnly")
									return target
										? "This task model does not accept images. Check Coding or remove the images."
										: "This model does not accept images. Choose a vision-capable model or remove the images.";
								if (checked.value === "changed")
									return target
										? "Task or model changed. Reopen the task and check the destination before retrying."
										: "The private conversation or model changed. Check the destination before sending again.";
							};
							const failure = await verify();
							if (failure) return failure;
							if (attachment?.kind !== "attach")
								return "Image uploads are unavailable in this conversation. Your draft is still here.";
							const destination = `${session}/${conversation}`;
							for (const { id, file } of pictures) {
								const saved = uploads.get(id);
								let part = saved?.destination === destination ? saved.part : undefined;
								if (!part) {
									try {
										const result = await attachment.attach.upload(file, () => {}, signal);
										if (result.kind === "landed") part = result.mention;
									} catch {
										// Never show raw transport errors or capability URLs.
									}
									if (!part)
										return "An image failed to upload. No message was sent; your text and images are still here.";
									uploads.set(id, { destination, part });
								}
								if (parts.length) parts.push("\n");
								parts.push(part);
							}
							const changed = await verify();
							if (changed) return changed;
							if (signal.aborted) return "Image send was interrupted before submission. Your draft is still here.";
						}
						if (target) {
							const files = parts.filter((part) => typeof part !== "string");
							return (await steer(text, requestId, { session, model, files }))
								? undefined
								: "Check Tasks and Coding before retrying guidance.";
						}
						const result = await write.run((ctx) => access.submit({ parts, requestId, whenBusy: "followUp" }, ctx));
						return result.kind === "done" ? undefined : uncertain;
					} finally {
						if (inFlight.current === controller) inFlight.current = null;
					}
				}
			: undefined;
	return (
		<>
			{open && conversation && feed.kind === "ready" && feed.held.can.read && (
				<div className={s.history}>
					<Transcript session={session} conversation={conversation} onShown={onShown} />
				</div>
			)}
			{images && where && NativeFiles?.slot === "attach" && <NativeFiles.component where={where} report={onReport} />}
			{form(
				send,
				isWaiting,
				images &&
					!!model &&
					(preflight.kind === "loading" ||
						attachment?.kind === "loading" ||
						(!!where && NativeFiles?.slot === "attach" && !attachment)),
			)}
			{target ? (
				<small>Task model: {model?.model ?? "unavailable"} · Change in Coding</small>
			) : (
				<div className={s.toolbar}>
					<button type="button" className={s.action} aria-expanded={open} onClick={() => expand(!open)}>
						{open ? "Hide chat" : "Show chat"}
					</button>
					<ModelPicker
						models={offered.kind === "ready" ? offered.rows : undefined}
						value={model}
						variant="ghost"
						onChange={
							config && conversation && !sending && !save.pending
								? (next) => void save.run((ctx) => config.setModel({ conversation, model: next }, ctx))
								: undefined
						}
					/>
					<a className={s.link} href={href}>
						Coding ↗
					</a>
				</div>
			)}
			{save.error && (
				<div role="alert" className={s.note}>
					Model change failed. Check Coding.
				</div>
			)}
		</>
	);
}
