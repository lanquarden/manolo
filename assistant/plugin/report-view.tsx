import { Fragment, memo, type ReactNode, useEffect, useEffectEvent, useState } from "react";
import {
	parse,
	type BlockNode,
	type InlineNode,
	type ListItemNode,
	type PhrasingNode,
} from "@earendil-works/elanor-markdown/core";
import { useAction, useHeld } from "@earendil-works/pi-roam/v1/web";
import { Supervision, type TaskSummary } from "./supervision.ts";
import s from "./report-view.module.css";

// The pinned lexer can leave emphasis delimiters in text. Handle simple pairs
// there only, never by rewriting the source, code or link destinations.
function emphasis(text: string) {
	return text
		.split(/(\*\*(?!\s)[^*\n]+(?<!\s)\*\*|\*(?!\s)[^*\n]+(?<!\s)\*|(?<!\w)_(?!\s)[^_\n]+(?<!\s)_(?!\w))/g)
		.map((part, i) =>
			i % 2 === 0 ? (
				part
			) : part.startsWith("**") ? (
				<strong key={i}>{part.slice(2, -2)}</strong>
			) : (
				<em key={i}>{part.slice(1, -1)}</em>
			),
		);
}
type Node = BlockNode | InlineNode | ListItemNode | PhrasingNode;
function content(nodes: readonly Node[]): ReactNode {
	return nodes.map((node, i) => <Fragment key={i}>{draw(node)}</Fragment>);
}
// Closed renderer: no raw HTML, local navigation, embeds, engines or interactive task boxes.
function draw(node: Node): ReactNode {
	switch (node.type) {
		case "paragraph":
			return <p>{content(node.children)}</p>;
		case "heading":
			return <h4>{content(node.children)}</h4>;
		case "text":
			return emphasis(node.value);
		case "list":
			return node.ordered ? <ol start={node.start}>{content(node.children)}</ol> : <ul>{content(node.children)}</ul>;
		case "listItem":
			return (
				<li>
					{node.task && (node.task.checked ? "[x] " : "[ ] ")}
					{content(node.children)}
				</li>
			);
		case "blockquote":
			return <blockquote>{content(node.children)}</blockquote>;
		case "strong":
			return <strong>{content(node.children)}</strong>;
		case "emphasis":
			return <em>{content(node.children)}</em>;
		case "strikethrough":
			return <del>{content(node.children)}</del>;
		case "break":
			return <br />;
		case "thematicBreak":
			return <hr />;
		case "link": {
			const url = node.target.kind === "web" ? URL.parse(node.target.href) : null;
			return url && ["https:", "http:"].includes(url.protocol) && !url.username && !url.password ? (
				<a href={url.href} target="_blank" rel="noopener noreferrer" title={url.href}>
					{content(node.children)} ↗
				</a>
			) : (
				content(node.children)
			);
		}
		case "image":
			return node.alt;
		case "codeBlock":
			return (
				<pre>
					<code>{node.code}</code>
				</pre>
			);
		case "inlineCode":
			return <code>{node.code}</code>;
		case "diagram":
			return (
				<pre>
					<code>{node.source}</code>
				</pre>
			);
		case "math":
			return <code>{node.tex}</code>;
		case "mention":
			return `@${node.name}`;
		case "fileReference":
			return `@${node.place}:${node.path}`;
		case "table":
			return (
				<table>
					<tbody>
						{[node.head, ...node.body].map((row, i) => (
							<tr key={i}>
								{row.children.map((cell, j) => (
									<td key={j}>{content(cell.children)}</td>
								))}
							</tr>
						))}
					</tbody>
				</table>
			);
		default:
			return content(node.children);
	}
}
export const ReportText = memo(function ReportText({ text }: { text: string }) {
	let body: ReactNode;
	try {
		body = content(parse(text, { breaks: true, allowedTags: {} }));
	} catch {
		body = <pre>{text}</pre>;
	}
	return <div className={s.words} dir="auto">{body}</div>;
});
const empty = [] as const;
function Response({ id, revision, report }: { id: string; revision: number; report: string }) {
	const hold = useHeld(Supervision, {}, empty);
	const held = hold.kind === "ready" ? hold.held : undefined;
	const read = useAction(held);
	const [text, setText] = useState<string | null>();
	const fetch = useEffectEvent(async () => {
		if (!held) return null;
		const result = await read.overlap((ctx) => held.plain.response({ id, revision, report }, ctx));
		return result.kind === "done" ? result.value : null;
	});
	// Recheck access while expanded. Collapse, navigation and new revisions discard the text.
	useEffect(() => {
		let closed = false,
			timer: ReturnType<typeof setTimeout>;
		async function tick() {
			const answer = document.hidden ? null : await fetch();
			if (closed) return;
			setText(answer);
			timer = setTimeout(tick, 5000);
		}
		setText(undefined);
		if (held) void tick();
		return () => {
			closed = true;
			clearTimeout(timer);
		};
	}, [held, id, revision, report]);
	if (!held || text === null) return <p>Response unavailable. Check the original session in Coding.</p>;
	return text === undefined ? <p role="status">Reading response…</p> : <ReportText text={text} />;
}

export function ReportView({ task }: { task: TaskSummary }) {
	const [open, setOpen] = useState(false);
	const report = task.lastReport;
	if (!report) return null;
	return (
		<div className={s.body}>
			<ReportText text={report.summary} />
			{report.detail && <ReportText text={report.detail} />}
			{report.turn ? (
				<details onToggle={(event) => setOpen(event.currentTarget.open)}>
					<summary>Full session response</summary>
					{open && <Response id={task.id} revision={task.revision} report={report.id} />}
				</details>
			) : (
				<small>No linked response. Check the session in Coding.</small>
			)}
		</div>
	);
}
