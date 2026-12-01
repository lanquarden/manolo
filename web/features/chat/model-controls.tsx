"use client";

// The model-profile and token-usage bar below the composer. Chat owns the settings request and saves.

import type { ChatSettings } from "@/features/chat/api";
import { chatUsageLine, contextText, profileLabel, usageText } from "@/features/chat/format";

export type ModelControlsProps = {
  settings: ChatSettings | null;
  // The value the select shows. It is the saved profile unless a save is in flight, so a refusal can put it back.
  choice: string;
  feedback: string;
  disabled: boolean;
  onChange: (profile: string | null) => void;
};

export function ModelControls({ settings, choice, feedback, disabled, onChange }: ModelControlsProps) {
  if (!settings) return null;
  const { default: defaultModel, profiles, profile, usage, context } = settings;
  const unavailable = profile !== null && !profiles.some((item) => item.id === profile);
  const line = chatUsageLine(usage, context);
  const description = [usage && `Conversation total: ${usageText(usage)} · CH = cache hit rate`, contextText(context)]
    .filter(Boolean).join(" · ");
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <label className="sr-only" htmlFor="chat-model">
        Model profile
      </label>
      <select
        aria-describedby="chat-model-status"
        className="max-w-full rounded border border-input bg-card px-2 py-1 text-xs text-foreground disabled:opacity-50"
        disabled={disabled || profiles.length < 2}
        id="chat-model"
        onChange={(event) => onChange(event.target.value === "" ? null : event.target.value)}
        value={choice}
      >
        <option value="">{`Default · ${profileLabel(defaultModel)}`}</option>
        {profiles.map((item) => (
          <option key={item.id} value={item.id}>{`${item.id} · ${profileLabel(item)}`}</option>
        ))}
        {unavailable && profile !== null ? <option value={profile}>{`${profile} (unavailable)`}</option> : null}
      </select>
      <span id="chat-model-status" role="status">
        {feedback || (unavailable ? "Choose an available profile before sending." : "")}
      </span>
      {line ? <span id="chat-usage" role="group" aria-label={description} title={description} className="basis-full tabular-nums">{line}</span> : null}
    </div>
  );
}
